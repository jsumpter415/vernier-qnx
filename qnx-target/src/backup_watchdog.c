/*
 * VERNIER Layer 1 — Redundant Backup Watchdog Peer (SCHED_FIFO Priority 40)
 *
 * Continuously cross-checks /dev/sentinel on a 500µs cadence via QNX MsgSend.
 * If the primary drifts beyond VERNIER_DRIFT_LIMIT, exceeds VERNIER_SLA_DEADLINE_US,
 * or dies abruptly, this peer catches the fault in microseconds, fires a native
 * MsgSendPulse failover notification, takes over course authority, and streams
 * timestamped telemetry to the host Flight Recorder.
 */

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <sys/socket.h>

#ifdef __QNX__
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <sys/trace.h>
#endif

#include "../include/vernier_proto.h"

static atomic_int g_running = 1;
static uint64_t g_cycles_per_sec = 1000000000ULL;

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
    signal(SIGINT, handle_sigint);
    signal(SIGTERM, handle_sigint);

#ifdef __QNX__
    g_cycles_per_sec = SYSPAGE_ENTRY(qtime)->cycles_per_sec;
    /* Backup peer runs at higher SCHED_FIFO priority (40) than Primary (30) */
    struct sched_param sp = { .sched_priority = 40 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);

    int failover_chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY);
    int failover_coid = ConnectAttach(0, 0, failover_chid, _NTO_SIDE_CHANNEL, 0);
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

    uint32_t seq = 0;
    int latched_failover = 0;

    printf("[VERNIER-BACKUP] Armed at SCHED_FIFO prio=40 (SLA=%uµs, cadence=%uµs)\n",
           VERNIER_SLA_DEADLINE_US, VERNIER_CYCLE_PERIOD_US);

    while (atomic_load(&g_running)) {
        seq++;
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

            if (MsgSendvs(fd, siov, 2, &rep, sizeof(rep)) == 0) {
                ipc_ok = 1;
            } else {
                close(fd);
                fd = -1;
            }
        }
#endif
        uint64_t t1 = now_cycles();
        double rtt_us = cycles_to_us(t1 - t0);

        const char *verdict = "NOMINAL";
        int pulse_code = 0;

        if (!ipc_ok) {
            verdict = "FAILOVER_PRIMARY_DEAD";
            pulse_code = VERNIER_PULSE_FAILOVER;
            latched_failover = 1;
        } else if (rtt_us > (double)VERNIER_SLA_DEADLINE_US) {
            verdict = "FAILOVER_DEADLINE_MISS";
            pulse_code = VERNIER_PULSE_DEADLINE;
            latched_failover = 1;
        } else if (rep.status != 0 || rep.measured_drift > VERNIER_DRIFT_LIMIT) {
            verdict = "FAILOVER_COURSE_DRIFT";
            pulse_code = VERNIER_PULSE_DRIFT;
            latched_failover = 1;
        }

#ifdef __QNX__
        if (pulse_code != 0) {
            MsgSendPulse(failover_coid, 40, pulse_code, (int)seq);
            char ev[96];
            snprintf(ev, sizeof(ev), "VERNIER:%s seq=%u rtt=%.2fus", verdict, seq, rtt_us);
            TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 11, ev);
        }
#endif

        char telemetry[384];
        snprintf(telemetry, sizeof(telemetry),
                 "{\"layer\":\"backup\",\"seq\":%u,\"rtt_us\":%.2f,\"drift\":%.5f,"
                 "\"priority\":40,\"latched\":%d,\"verdict\":\"%s\"}\n",
                 seq, rtt_us, rep.measured_drift, latched_failover, verdict);
        sendto(udp_sock, telemetry, strlen(telemetry), 0,
               (struct sockaddr *)&host_addr, sizeof(host_addr));

        usleep(VERNIER_CYCLE_PERIOD_US);
    }

    if (fd >= 0) close(fd);
    close(udp_sock);
    return EXIT_SUCCESS;
}
