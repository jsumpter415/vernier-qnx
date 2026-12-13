/*
 * VERNIER Layer 1 — Redundant Backup Watchdog Peer (SCHED_FIFO Priority 40)
 *
 * Continuously cross-checks /dev/sentinel on a 500µs cadence via QNX MsgSend.
 * If the primary drifts beyond VERNIER_DRIFT_LIMIT, exceeds VERNIER_SLA_DEADLINE_US,
 * or dies abruptly, this peer catches the fault in microseconds, fires a native
 * MsgSendPulse failover notification, selects the backup heading for the workbench, and streams
 * timestamped telemetry to the host Flight Recorder.
 */

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <semaphore.h>
#include <time.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <sys/mman.h>
#include <sys/socket.h>

#ifdef __QNX__
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <sys/trace.h>
#endif

#include "../include/vernier_proto.h"

static atomic_int g_running = 1;
static uint64_t g_cycles_per_sec = 1000000000ULL;

#ifdef __QNX__
static atomic_uint received_seq;
static sem_t pulse_ack;
static uint64_t session_id;

static void incident_event(const char *stage, uint32_t seq) {
    char text[112];
    snprintf(text, sizeof(text), "VERNIER:%s seq=%u session=%llu", stage, seq,
             (unsigned long long)session_id);
    TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 11, text);
}

/* Dedicated SCHED_FIFO prio-40 pulse consumer so failover_chid never overflows
 * and real QNX REC_PULSE events are recorded by tracelogger. */
static void *pulse_consumer_thread(void *arg) {
    int chid = *(int *)arg;
    struct sched_param sp = { .sched_priority = 40 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);

    struct _pulse pulse;
    while (atomic_load(&g_running)) {
        int rcvid = MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL);
        if (rcvid == 0) {
            if (pulse.code == _PULSE_CODE_DISCONNECT) break;
            if (pulse.code == VERNIER_PULSE_FAILOVER || pulse.code == VERNIER_PULSE_DEADLINE ||
                pulse.code == VERNIER_PULSE_DRIFT) {
                uint32_t id = (uint32_t)pulse.value.sival_int;
                incident_event("PULSE_RECEIVED", id);
                atomic_store_explicit(&received_seq, id, memory_order_release);
                sem_post(&pulse_ack);
            }
        }
    }
    return NULL;
}
#endif

static inline uint64_t now_cycles(void) {
#ifdef __QNX__
    return ClockCycles();
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
#endif
}

static inline double cycles_to_us(uint64_t delta) {
    return ((double)delta * 1000000.0) / (double)g_cycles_per_sec;
}

static void handle_sigint(int sig) {
    (void)sig;
    atomic_store(&g_running, 0);
}

int main(int argc, char **argv) {
    const char *host_ip = (argc > 1) ? argv[1] : VERNIER_DEFAULT_HOST_IP;
    double sla_deadline_us = (argc > 2) ? atof(argv[2]) : (double)VERNIER_SLA_DEADLINE_US;
    if (sla_deadline_us <= 0.0) sla_deadline_us = (double)VERNIER_SLA_DEADLINE_US;
    signal(SIGINT, handle_sigint);
    signal(SIGTERM, handle_sigint);

#ifdef __QNX__
    g_cycles_per_sec = SYSPAGE_ENTRY(qtime)->cycles_per_sec;
    /* Backup peer runs at higher SCHED_FIFO priority (40) than Primary (30) */
    struct sched_param sp = { .sched_priority = 40 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);

    int failover_chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY);
    int failover_coid = ConnectAttach(0, 0, failover_chid, _NTO_SIDE_CHANNEL, 0);
    pthread_t t_pulse;
    session_id = now_cycles();
    if (sem_init(&pulse_ack, 0, 0) != 0 || failover_chid < 0 || failover_coid < 0 ||
        pthread_create(&t_pulse, NULL, pulse_consumer_thread, &failover_chid) != 0) {
        fprintf(stderr, "Cannot start watchdog notification channel.\n");
        return EXIT_FAILURE;
    }
#endif

    int udp_sock = socket(AF_INET, SOCK_DGRAM, 0);
    struct sockaddr_in host_addr;
    memset(&host_addr, 0, sizeof(host_addr));
    host_addr.sin_family = AF_INET;
    host_addr.sin_port   = htons(VERNIER_TELEMETRY_PORT);
    inet_pton(AF_INET, host_ip, &host_addr.sin_addr);

    int fd = open(VERNIER_DEVICE_PATH, O_RDWR);
    if (fd < 0) {
        fprintf(stderr, "[VERNIER-BACKUP] Waiting for %s: %s\n", VERNIER_DEVICE_PATH, strerror(errno));
    }

    vernier_shm_ring_t *shm_ring = NULL;
    {
        int sfd = shm_open(VERNIER_SHM_NAME, O_RDWR, 0);
        if (sfd >= 0) {
            void *ptr = mmap(NULL, sizeof(vernier_shm_ring_t),
                             PROT_READ | PROT_WRITE, MAP_SHARED, sfd, 0);
            close(sfd);
            if (ptr != MAP_FAILED) {
                shm_ring = (vernier_shm_ring_t *)ptr;
            }
        }
    }

    uint32_t seq = 0;
    uint32_t seen_reset_epoch = 0;
    int latched_failover = 0;
    uint32_t incident = 0;
    int backup_selected = 0;
    int primary_lost = (fd < 0);
    uint64_t primary_lost_cycles = primary_lost ? now_cycles() : 0ULL;
    double last_recovery_us = 0.0;
    double last_shm_rtt_us = 0.0;

    printf("[VERNIER-BACKUP] Armed at SCHED_FIFO prio=40 (SLA=%.0fµs, cadence=%uµs)\n",
           sla_deadline_us, VERNIER_CYCLE_PERIOD_US);

    while (atomic_load(&g_running)) {
        if (++seq == 0) ++seq; /* reserve zero for idle */
        if (fd < 0) {
            fd = open(VERNIER_DEVICE_PATH, O_RDWR);
        }
        double nominal_heading = sin((double)seq * 0.04) * 0.5;
        uint64_t t0 = now_cycles();

        vernier_course_msg_t req = {
            .type         = VERNIER_MSG_COURSE_CHECK,
            .flags        = 0,
            .seq          = seq,
            .tx_cycles    = t0,
            .heading_rad  = nominal_heading,
            .velocity_mps = 12.5,
            .checksum     = vernier_compute_checksum(seq, nominal_heading, 12.5)
        };
        vernier_course_reply_t rep;
        memset(&rep, 0, sizeof(rep));

        int ipc_ok = 0;
        int timed_out = 0;
#ifdef __QNX__
        if (fd >= 0) {
            io_msg_t hdr;
            hdr.i.type    = _IO_MSG;
            hdr.i.combine_len = sizeof(hdr.i);
            hdr.i.mgrid   = _IOMGR_PRIVATE_BASE;
            hdr.i.subtype = VERNIER_MSG_COURSE_CHECK;

            iov_t siov[2];
            SETIOV(&siov[0], &hdr, sizeof(hdr));
            SETIOV(&siov[1], &req, sizeof(req));

            /* Bound a stalled request separately from the measured 250 us SLA. */
            uint64_t timeout_ns = 10000000ULL;
            struct sigevent unblock;
            SIGEV_UNBLOCK_INIT(&unblock);
            if (TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                             &unblock, &timeout_ns, NULL) == -1) {
                perror("TimerTimeout");
                return EXIT_FAILURE;
            }
            int rc = MsgSendvs(fd, siov, 2, &rep, sizeof(rep));
            if (rc == 0 && rep.seq == seq) {
                ipc_ok = 1;
            } else if (rc < 0 && errno == ETIMEDOUT) {
                incident_event("IPC_TIMEOUT", seq);
                timed_out = 1;
            } else {
                close(fd);
                fd = -1;
                if (!primary_lost) {
                    primary_lost = 1;
                    primary_lost_cycles = now_cycles();
                }
            }
        }
#endif
        uint64_t t1 = now_cycles();
        double rtt_us = cycles_to_us(t1 - t0);

#ifdef __QNX__
        /* Record detection separately even if a deadline miss takes pulse precedence. */
        if (ipc_ok && rep.seq == seq && rep.measured_drift > VERNIER_DRIFT_LIMIT) {
            char detected[96];
            snprintf(detected, sizeof(detected), "VERNIER:DRIFT_DETECTED seq=%u tx=%llu",
                     seq, (unsigned long long)t0);
            TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 11, detected);
        }
        if (ipc_ok && rep.seq == seq) {
            char sample[96];
            snprintf(sample, sizeof(sample), "VERNIER:IPC_RTT seq=%u rtt=%.3fus", seq, rtt_us);
            TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 11, sample);
        }
#endif

        /* Drain lock-free SPSC /vernier_ring with acquire semantics for zero-copy SHM latency */
        if (shm_ring == NULL) {
            int sfd = shm_open(VERNIER_SHM_NAME, O_RDWR, 0);
            if (sfd >= 0) {
                void *ptr = mmap(NULL, sizeof(vernier_shm_ring_t),
                                 PROT_READ | PROT_WRITE, MAP_SHARED, sfd, 0);
                close(sfd);
                if (ptr != MAP_FAILED) {
                    shm_ring = (vernier_shm_ring_t *)ptr;
                }
            }
        }
        static uint32_t local_gen = 0;
        if (!ipc_ok) {
            last_shm_rtt_us = 0.0;
        } else if (shm_ring != NULL) {
            uint32_t gen  = atomic_load_explicit(&shm_ring->generation, memory_order_acquire);
            uint32_t head = atomic_load_explicit(&shm_ring->head, memory_order_acquire);
            uint32_t tail = atomic_load_explicit(&shm_ring->tail, memory_order_relaxed);
            if (gen != local_gen || (uint32_t)(head - tail) > VERNIER_RING_SLOTS) {
                /* Discard stale pre-crash slots across Phoenix respawn */
                local_gen = gen;
                tail = head;
                last_shm_rtt_us = 0.0;
            }
            uint64_t drain_cyc = now_cycles();
            while (tail != head) {
                const vernier_ring_slot_t *slot = &shm_ring->slots[tail % VERNIER_RING_SLOTS];
                if (slot->tx_cycles > 0 && drain_cyc >= slot->tx_cycles) {
                    last_shm_rtt_us = cycles_to_us(drain_cyc - slot->tx_cycles);
                } else {
                    last_shm_rtt_us = 0.0;
                }
                tail++;
            }
            atomic_store_explicit(&shm_ring->tail, tail, memory_order_release);
        }

        if (ipc_ok && primary_lost) {
            last_recovery_us = cycles_to_us(t1 - primary_lost_cycles);
            primary_lost = 0;
            /* Sync seen_reset_epoch to newly respawned primary so epoch=0 doesn't
             * falsely trigger a latch reset and wipe last_recovery_us before sendto. */
            seen_reset_epoch = rep.reset_epoch;
#ifdef __QNX__
            char relock_ev[96];
            snprintf(relock_ev, sizeof(relock_ev),
                     "VERNIER:PHOENIX_RELOCK seq=%u recovery_us=%.2f",
                     seq, last_recovery_us);
            TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 11, relock_ev);
#endif
            printf("[VERNIER-BACKUP] Phoenix relock on %s in %.2f us (seq=%u)\n",
                   VERNIER_DEVICE_PATH, last_recovery_us, seq);
        }

        if (ipc_ok && rep.reset_epoch > seen_reset_epoch) {
            seen_reset_epoch = rep.reset_epoch;
            latched_failover = 0;

            last_recovery_us = 0.0;
        }

        const char *verdict = "NOMINAL";
        int pulse_code = 0;
        int pulse_sent = 0;

        if (!ipc_ok) {
            verdict = timed_out ? "FAILOVER_IPC_TIMEOUT" : "FAILOVER_PRIMARY_DEAD";
            pulse_code = VERNIER_PULSE_FAILOVER;
            latched_failover = 1;
        } else if (rtt_us > sla_deadline_us) {
            verdict = "FAILOVER_DEADLINE_MISS";
            pulse_code = VERNIER_PULSE_DEADLINE;
            latched_failover = 1;
        } else if (rep.status != 0 || rep.measured_drift > VERNIER_DRIFT_LIMIT) {
            verdict = "FAILOVER_COURSE_DRIFT";
            pulse_code = VERNIER_PULSE_DRIFT;
            latched_failover = 1;
        }

#ifdef __QNX__
        /* One notification per continuous fault. Retry a failed send on the next check.
         * The receiver may run before MsgSendPulse returns, so record both edges. */
        if (pulse_code && !incident) {
            incident_event("FAULT_DETECTED", seq);
            pulse_sent = MsgSendPulse(failover_coid, 40, pulse_code, (int)seq) == 0;
            incident_event(pulse_sent ? "PULSE_SENT" : "PULSE_FAILED", seq);

            char ev[128];
            snprintf(ev, sizeof(ev), "VERNIER:%s seq=%u rtt=%.3fus session=%llu",
                     verdict, seq, rtt_us, (unsigned long long)session_id);
            TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 11, ev);
            /* Wait only on this fault cycle. A late pulse may never select
             * a backup on a healthy cycle or suppress the next notification. */
            if (pulse_sent) {
                struct timespec until;
                clock_gettime(CLOCK_MONOTONIC, &until);
                until.tv_nsec += 3000000L;
                if (until.tv_nsec >= 1000000000L) {
                    ++until.tv_sec;
                    until.tv_nsec -= 1000000000L;
                }
                for (;;) {
                    if (sem_timedwait_monotonic(&pulse_ack, &until) != 0) {
                        if (errno == EINTR && atomic_load(&g_running)) continue;
                        break;
                    }
                    if (atomic_load_explicit(&received_seq, memory_order_acquire) == seq) {
                        incident = seq;
                        backup_selected = 1;
                        incident_event("BACKUP_SELECTED", incident);
                        break;
                    }
                }
                if (!backup_selected) incident_event("ACK_MISSING", seq);
            }
        } else if (backup_selected && !pulse_code) {
            incident_event("PRIMARY_HEALTHY", incident);
            backup_selected = 0;
            incident_event("PRIMARY_SELECTED", incident);
            incident = 0;
            atomic_store(&received_seq, 0);
        }
#endif
        /* Only select a known-good course. This output is local to the workbench. */
        const char *source = backup_selected ? "backup" : pulse_code ? "unavailable" : "primary";
        char heading[48] = "null";
        if (backup_selected || !pulse_code) {
            snprintf(heading, sizeof(heading), "%.6f", backup_selected ? nominal_heading : rep.expected_heading_rad);
        }

        char handler[48] = "null";
        if (ipc_ok && rep.seq == seq && rep.reply_cycles >= rep.rx_cycles) {
            snprintf(handler, sizeof(handler), "%.2f", cycles_to_us(rep.reply_cycles - rep.rx_cycles));
        }
        char telemetry[448];
        snprintf(telemetry, sizeof(telemetry),
                 "{\"layer\":\"backup\",\"seq\":%u,\"rtt_us\":%.2f,\"shm_rtt_us\":%.2f,\"drift\":%.5f,"
                 "\"course_source\":\"%s\",\"heading_rad\":%s,\"handler_us\":%s,\"pulse_sent\":%d,\"priority\":40,\"latched\":%d,\"recovery_us\":%.2f,\"verdict\":\"%s\"}\n",
                 seq, rtt_us, last_shm_rtt_us, rep.measured_drift,
                 source, heading, handler, pulse_sent, latched_failover, last_recovery_us, verdict);
        sendto(udp_sock, telemetry, strlen(telemetry), 0,
               (struct sockaddr *)&host_addr, sizeof(host_addr));

        usleep(VERNIER_CYCLE_PERIOD_US);
    }

    if (shm_ring != NULL) munmap(shm_ring, sizeof(vernier_shm_ring_t));
    if (fd >= 0) close(fd);
    close(udp_sock);
    return EXIT_SUCCESS;
}
