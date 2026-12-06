/*
 * VERNIER Layer 1 — Primary QNX 8.0 Resource Manager (/dev/sentinel)
 *
 * Uses native QNX Neutrino 8.0 primitives:
 *   - resmgr_attach / dispatch_create / dispatch_handler (/dev/sentinel)
 *   - MsgSend / MsgReceive / MsgReply for synchronous mutual course checks
 *   - ClockCycles() + SYSPAGE_ENTRY(qtime)->cycles_per_sec for sub-µs timing
 *   - TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT) to stamp course checks into .kev traces
 *   - SCHED_FIFO real-time scheduling + PTHREAD_PRIO_INHERIT mutexes
 */

#include <errno.h>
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
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <sys/trace.h>
#endif

#include "../include/vernier_proto.h"

static atomic_uint g_fault_mask  = FAULT_NONE;
static atomic_uint g_seq         = 0;
static atomic_uint g_reset_epoch = 0;
static atomic_int  g_running     = 1;

static uint64_t    g_cycles_per_sec = 1000000000ULL;
static int         g_udp_sock       = -1;
static struct sockaddr_in g_host_addr;

static pthread_mutex_t g_shared_bus_lock;
static volatile uint64_t g_hog_sink = 0;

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

static void emit_trace_marker(const char *tag, uint32_t seq, double value_us) {
#ifdef __QNX__
    char buf[96];
    snprintf(buf, sizeof(buf), "VERNIER:%s seq=%u us=%.2f", tag, seq, value_us);
    TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 10, buf);
#else
    (void)tag; (void)seq; (void)value_us;
#endif
}

static void send_udp_telemetry(const char *json_line) {
    if (g_udp_sock < 0) return;
    sendto(g_udp_sock, json_line, strlen(json_line), 0,
           (struct sockaddr *)&g_host_addr, sizeof(g_host_addr));
}

/* Low-priority thread used to provoke real priority inversion when FAULT_PRIORITY_INVERSION is armed */
static void *low_prio_contender(void *arg) {
    (void)arg;
#ifdef __QNX__
    struct sched_param sp = { .sched_priority = 10 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
#endif
    while (atomic_load(&g_running)) {
        if (atomic_load(&g_fault_mask) & FAULT_PRIORITY_INVERSION) {
            pthread_mutex_lock(&g_shared_bus_lock);
            /* Hold lock ~420µs so medium-priority starvation or un-inherited lock shows on tracelogger */
            uint64_t start = now_cycles();
            while (cycles_to_us(now_cycles() - start) < 420.0) {
                g_hog_sink++;
            }
            pthread_mutex_unlock(&g_shared_bus_lock);
        }
        usleep(2000);
    }
    return NULL;
}

/* Medium-priority CPU burner used when FAULT_CPU_STARVATION is armed */
static void *cpu_starvation_worker(void *arg) {
    (void)arg;
#ifdef __QNX__
    struct sched_param sp = { .sched_priority = 22 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
#endif
    while (atomic_load(&g_running)) {
        if (atomic_load(&g_fault_mask) & FAULT_CPU_STARVATION) {
            uint64_t start = now_cycles();
            while (cycles_to_us(now_cycles() - start) < 1500.0) {
                g_hog_sink ^= (g_hog_sink + 17u);
            }
        } else {
            usleep(5000);
        }
    }
    return NULL;
}

/* UDP fault-control listener (:48002) so VERNIER host UI switches control live QNX 8.0 directly */
static void *udp_fault_listener(void *arg) {
    (void)arg;
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    if (s < 0) return NULL;
    int opt = 1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family      = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port        = htons(48002);
    if (bind(s, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(s);
        return NULL;
    }

    char buf[64];
    while (atomic_load(&g_running)) {
        ssize_t n = recv(s, buf, sizeof(buf) - 1, 0);
        if (n <= 0) continue;
        buf[n] = '\0';
        if (strncmp(buf, "reset", 5) == 0) {
            atomic_store(&g_fault_mask, FAULT_NONE);
            atomic_fetch_add(&g_reset_epoch, 1);
            emit_trace_marker("RESET_LATCH", atomic_load(&g_seq), 0.0);
        } else {
            uint32_t mask = FAULT_NONE;
            if (strncmp(buf, "cpu", 3) == 0)        mask = FAULT_CPU_STARVATION;
            else if (strncmp(buf, "prio", 4) == 0)  mask = FAULT_PRIORITY_INVERSION;
            else if (strncmp(buf, "drift", 5) == 0) mask = FAULT_COURSE_DRIFT;
            else if (strncmp(buf, "kill", 4) == 0)  mask = FAULT_KILL_PRIMARY;
            if (mask == FAULT_NONE) continue;

            int enable = (strstr(buf, "off") == NULL);
            if (enable) {
                atomic_fetch_or(&g_fault_mask, mask);
                emit_trace_marker("FAULT_ARMED", mask, 0.0);
                if (mask & FAULT_KILL_PRIMARY) {
                    emit_trace_marker("PRIMARY_KILLED", atomic_load(&g_seq), 0.0);
                    _exit(99);
                }
            } else {
                atomic_fetch_and(&g_fault_mask, ~mask);
                emit_trace_marker("FAULT_CLEARED", mask, 0.0);
            }
        }
    }
    close(s);
    return NULL;
}

#ifdef __QNX__
static int io_msg_handler(resmgr_context_t *ctp, io_msg_t *msg, RESMGR_OCB_T *ocb) {
    (void)ocb;
    uint16_t subtype = msg->i.subtype;
    uint64_t rx_cyc  = now_cycles();

    if (subtype == VERNIER_MSG_INJECT_FAULT) {
        vernier_fault_msg_t fmsg;
        if (resmgr_msgread(ctp, &fmsg, sizeof(fmsg), sizeof(io_msg_t)) < (int)sizeof(fmsg)) {
            return EINVAL;
        }
        if (fmsg.action == 2) {
            atomic_store(&g_fault_mask, FAULT_NONE);
            atomic_fetch_add(&g_reset_epoch, 1);
            emit_trace_marker("RESET_LATCH", atomic_load(&g_seq), 0.0);
        } else if (fmsg.action == 1) {
            atomic_fetch_or(&g_fault_mask, fmsg.fault_mask);
            emit_trace_marker("FAULT_ARMED", fmsg.fault_mask, 0.0);
            if (fmsg.fault_mask & FAULT_KILL_PRIMARY) {
                emit_trace_marker("PRIMARY_KILLED", atomic_load(&g_seq), 0.0);
                MsgReply(ctp->rcvid, EOK, NULL, 0);
                _exit(99); /* Hard abrupt exit so backup peer catches dead primary in µs */
            }
        } else {
            atomic_fetch_and(&g_fault_mask, ~fmsg.fault_mask);
            emit_trace_marker("FAULT_CLEARED", fmsg.fault_mask, 0.0);
        }
        MsgReply(ctp->rcvid, EOK, NULL, 0);
        return _RESMGR_NOREPLY;
    }

    if (subtype == VERNIER_MSG_COURSE_CHECK) {
        vernier_course_msg_t req;
        if (resmgr_msgread(ctp, &req, sizeof(req), sizeof(io_msg_t)) < (int)sizeof(req)) {
            return EINVAL;
        }
        atomic_store(&g_seq, req.seq);

        uint32_t faults = atomic_load(&g_fault_mask);
        if (faults & FAULT_PRIORITY_INVERSION) {
            pthread_mutex_lock(&g_shared_bus_lock);
            pthread_mutex_unlock(&g_shared_bus_lock);
        }

        uint32_t expected_cksum = vernier_compute_checksum(req.seq, req.heading_rad, req.velocity_mps);
        int cksum_bad = (req.checksum != expected_cksum);

        double expected_heading = sin((double)req.seq * 0.04) * 0.5;
        double actual_heading   = req.heading_rad;
        if (faults & FAULT_COURSE_DRIFT) {
            actual_heading += 0.085; /* Deliberate trajectory slip beyond 0.015 tolerance */
        }

        double drift = fabs(actual_heading - expected_heading);
        uint64_t reply_cyc = now_cycles();
        double handler_us  = cycles_to_us(reply_cyc - rx_cyc);

        uint32_t status = 0u;
        if (cksum_bad) status = 2u;
        else if (drift > VERNIER_DRIFT_LIMIT) status = 1u;

        vernier_course_reply_t rep = {
            .seq                  = req.seq,
            .status               = status,
            .reset_epoch          = atomic_load(&g_reset_epoch),
            .active_priority      = 30u,
            .rx_cycles            = rx_cyc,
            .reply_cycles         = reply_cyc,
            .expected_heading_rad = expected_heading,
            .measured_drift       = drift
        };

        emit_trace_marker(rep.status == 0 ? "COURSE_OK" : "COURSE_DRIFT", req.seq, handler_us);

        char telemetry[320];
        snprintf(telemetry, sizeof(telemetry),
                 "{\"layer\":\"primary\",\"seq\":%u,\"handler_us\":%.2f,\"drift\":%.5f,"
                 "\"priority\":%u,\"fault_mask\":%u,\"status\":%u}\n",
                 req.seq, handler_us, drift, rep.active_priority, faults, rep.status);
        send_udp_telemetry(telemetry);

        MsgReply(ctp->rcvid, EOK, &rep, sizeof(rep));
        return _RESMGR_NOREPLY;
    }

    return ENOSYS;
}
#endif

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
    struct sched_param sp = { .sched_priority = 30 };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
#endif

    pthread_mutexattr_t mattr;
    pthread_mutexattr_init(&mattr);
#ifdef PTHREAD_PRIO_INHERIT
    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_INHERIT);
#endif
    pthread_mutex_init(&g_shared_bus_lock, &mattr);

    g_udp_sock = socket(AF_INET, SOCK_DGRAM, 0);
    memset(&g_host_addr, 0, sizeof(g_host_addr));
    g_host_addr.sin_family = AF_INET;
    g_host_addr.sin_port   = htons(VERNIER_TELEMETRY_PORT);
    inet_pton(AF_INET, host_ip, &g_host_addr.sin_addr);

    pthread_t t_low, t_hog, t_udp;
    pthread_create(&t_low, NULL, low_prio_contender, NULL);
    pthread_create(&t_hog, NULL, cpu_starvation_worker, NULL);
    pthread_create(&t_udp, NULL, udp_fault_listener, NULL);

#ifdef __QNX__
    dispatch_t *dpp = dispatch_create();
    if (!dpp) {
        perror("dispatch_create");
        return EXIT_FAILURE;
    }

    resmgr_attr_t resmgr_attr;
    memset(&resmgr_attr, 0, sizeof(resmgr_attr));
    resmgr_attr.nparts_max = 1;
    resmgr_attr.msg_max_size = 2048;

    static resmgr_connect_funcs_t connect_funcs;
    static resmgr_io_funcs_t      io_funcs;
    static iofunc_attr_t          attr;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs, _RESMGR_IO_NFUNCS, &io_funcs);
    io_funcs.msg = io_msg_handler;
    iofunc_attr_init(&attr, S_IFNAM | 0666, 0, 0);

    int id = resmgr_attach(dpp, &resmgr_attr, VERNIER_DEVICE_PATH,
                           _FTYPE_ANY, 0, &connect_funcs, &io_funcs, &attr);
    if (id == -1) {
        perror("resmgr_attach(/dev/sentinel)");
        return EXIT_FAILURE;
    }

    printf("[VERNIER] Primary Resource Manager active at %s (ClockCycles=%llu Hz, host=%s:%d)\n",
           VERNIER_DEVICE_PATH, (unsigned long long)g_cycles_per_sec, host_ip, VERNIER_TELEMETRY_PORT);
    emit_trace_marker("SENTINEL_BOOT", 0, 0.0);

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    while (atomic_load(&g_running)) {
        if ((ctp = dispatch_block(ctp)) == NULL) {
            if (errno == EINTR) continue;
            perror("dispatch_block");
            break;
        }
        dispatch_handler(ctp);
    }
#else
    printf("[VERNIER] Host preview build — compile with `npm run qnx:build` for QNX 8.0 /dev/sentinel.\n");
#endif

    atomic_store(&g_running, 0);
    pthread_join(t_low, NULL);
    pthread_join(t_hog, NULL);
    return EXIT_SUCCESS;
}
