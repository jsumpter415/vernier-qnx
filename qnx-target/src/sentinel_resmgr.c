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

#include <ctype.h>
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
#include <sys/mman.h>
#include <sys/socket.h>

#ifdef __QNX__
#define THREAD_POOL_PARAM_T dispatch_context_t
#include <devctl.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#if defined(__has_include) && __has_include(<sys/sched_aps.h>)
#include <sys/sched_aps.h>
#define VERNIER_HAS_APS 1
#endif
#include <sys/syspage.h>
#include <sys/trace.h>
#endif

#include "../include/vernier_proto.h"

static atomic_uint g_fault_mask  = FAULT_NONE;
static atomic_uint g_seq         = 0;
static atomic_uint g_reset_epoch = 0;
static atomic_int  g_running     = 1;
static atomic_int  g_aps_active  = 0;
#ifdef VERNIER_HAS_APS
static atomic_int  g_aps_hog_id  = -1;
#endif

static uint64_t    g_cycles_per_sec = 1000000000ULL;
static int         g_udp_sock       = -1;
static struct sockaddr_in g_host_addr;

static pthread_mutex_t g_shared_bus_lock;
static pthread_mutex_t g_telemetry_lock = PTHREAD_MUTEX_INITIALIZER;
static double          g_last_handler_us = 0.0;
static double          g_last_drift      = 0.0;
static uint32_t        g_active_priority = VERNIER_PRIMARY_PRIO;
static volatile uint64_t g_hog_sink = 0;

static vernier_shm_ring_t *g_shm_ring = NULL;
static int                 g_shm_fd   = -1;

#ifdef __QNX__
static iofunc_notify_t  g_notify[3];
static pthread_mutex_t  g_notify_lock = PTHREAD_MUTEX_INITIALIZER;
#endif

static void notify_fault_transition(void) {
#ifdef __QNX__
    pthread_mutex_lock(&g_notify_lock);
    if (IOFUNC_NOTIFY_INPUT_CHECK(g_notify, 1, 0)) {
        iofunc_notify_trigger(g_notify, 1, IOFUNC_NOTIFY_INPUT);
    }
    if (IOFUNC_NOTIFY_OBAND_CHECK(g_notify, 1, 0)) {
        iofunc_notify_trigger(g_notify, 1, IOFUNC_NOTIFY_OBAND);
    }
    pthread_mutex_unlock(&g_notify_lock);
#endif
}

/* Optional QNX Adaptive Partitioning Scheduler (APS) budget isolation:
 * Guarantees 70% CPU budget for critical /dev/sentinel and caps untrusted
 * CPU-starvation threads at 20% when the APS scheduler module is present in IFS. */
static void init_aps_partitions(void) {
#ifdef VERNIER_HAS_APS
    sched_aps_info aps_info;
    APS_INIT_DATA(&aps_info);
    if (SchedCtl(SCHED_APS_QUERY_PARMS, &aps_info, sizeof(aps_info)) != EOK) {
        printf("[VERNIER] QNX APS module not loaded in IFS — using SCHED_FIFO priority isolation.\n");
        return;
    }

    int crit_id = -1;
    sched_aps_create_parms crit;
    APS_INIT_DATA(&crit);
    crit.name = "vernier_crit";
    crit.budget_percent = 70;
    crit.critical_budget_ms = 5;
    if (SchedCtl(SCHED_APS_CREATE_PARTITION, &crit, sizeof(crit)) == EOK) {
        crit_id = crit.id;
    } else {
        sched_aps_lookup_parms lk;
        APS_INIT_DATA(&lk);
        lk.name = "vernier_crit";
        if (SchedCtl(SCHED_APS_LOOKUP, &lk, sizeof(lk)) == EOK) {
            crit_id = lk.id;
        }
    }

    int joined_crit = 0;
    if (crit_id >= 0) {
        sched_aps_join_parms join;
        APS_INIT_DATA(&join);
        join.id = crit_id;
        join.pid = 0;
        join.tid = 0;
        if (SchedCtl(SCHED_APS_JOIN_PARTITION, &join, sizeof(join)) == EOK) {
            joined_crit = 1;
        }
    }

    int hog_id = -1;
    sched_aps_create_parms hog;
    APS_INIT_DATA(&hog);
    hog.name = "vernier_hog";
    hog.budget_percent = 20;
    hog.critical_budget_ms = 0;
    if (SchedCtl(SCHED_APS_CREATE_PARTITION, &hog, sizeof(hog)) == EOK) {
        hog_id = hog.id;
    } else {
        sched_aps_lookup_parms lk;
        APS_INIT_DATA(&lk);
        lk.name = "vernier_hog";
        if (SchedCtl(SCHED_APS_LOOKUP, &lk, sizeof(lk)) == EOK) {
            hog_id = lk.id;
        }
    }
    if (hog_id >= 0) {
        atomic_store(&g_aps_hog_id, hog_id);
    }

    if (joined_crit) {
        atomic_store(&g_aps_active, 1);
        printf("[VERNIER] QNX Adaptive Partitioning active (vernier_crit=70%%, vernier_hog=20%%)\n");
    }
#endif
}

static void init_shm_ring(void) {
    g_shm_fd = shm_open(VERNIER_SHM_NAME, O_CREAT | O_RDWR, 0666);
    if (g_shm_fd < 0) {
        perror("[VERNIER] shm_open(/vernier_ring)");
        return;
    }
    if (ftruncate(g_shm_fd, (off_t)sizeof(vernier_shm_ring_t)) < 0) {
        perror("[VERNIER] ftruncate(/vernier_ring)");
        close(g_shm_fd);
        g_shm_fd = -1;
        return;
    }
    void *ptr = mmap(NULL, sizeof(vernier_shm_ring_t),
                     PROT_READ | PROT_WRITE, MAP_SHARED, g_shm_fd, 0);
    if (ptr == MAP_FAILED) {
        perror("[VERNIER] mmap(/vernier_ring)");
        close(g_shm_fd);
        g_shm_fd = -1;
        return;
    }
    g_shm_ring = (vernier_shm_ring_t *)ptr;
    /* Producer owns head + generation; never clobber consumer-owned tail on respawn. */
    memset(g_shm_ring->slots, 0, sizeof(g_shm_ring->slots));
    atomic_store_explicit(&g_shm_ring->head, 0u, memory_order_release);
    atomic_fetch_add_explicit(&g_shm_ring->generation, 1u, memory_order_acq_rel);
}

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
#ifdef VERNIER_HAS_APS
    int hog_id = atomic_load(&g_aps_hog_id);
    if (hog_id >= 0) {
        sched_aps_join_parms join;
        APS_INIT_DATA(&join);
        join.id = hog_id;
        join.pid = 0;
        join.tid = 0;
        SchedCtl(SCHED_APS_JOIN_PARTITION, &join, sizeof(join));
    }
#endif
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

/* Parse and apply a text fault command ("drift on", "cpu off", "prio on", "kill on", "reset").
 * Shared by both UDP :48002 control and POSIX io_write on /dev/sentinel. */
static int apply_fault_command(const char *raw_cmd, int *should_kill) {
    if (should_kill) *should_kill = 0;
    if (!raw_cmd) return 0;

    const char *p = raw_cmd;
    while (*p && isspace((unsigned char)*p)) p++;
    if (*p == '\0') return 0;

    if (strncmp(p, "reset", 5) == 0) {
        atomic_store(&g_fault_mask, FAULT_NONE);
        atomic_fetch_add(&g_reset_epoch, 1);
        emit_trace_marker("RESET_LATCH", atomic_load(&g_seq), 0.0);
        notify_fault_transition();
        return 1;
    }

    uint32_t mask = FAULT_NONE;
    if (strncmp(p, "cpu", 3) == 0)        mask = FAULT_CPU_STARVATION;
    else if (strncmp(p, "prio", 4) == 0)  mask = FAULT_PRIORITY_INVERSION;
    else if (strncmp(p, "drift", 5) == 0) mask = FAULT_COURSE_DRIFT;
    else if (strncmp(p, "kill", 4) == 0)  mask = FAULT_KILL_PRIMARY;
    if (mask == FAULT_NONE) return 0;

    int enable = (strstr(p, "off") == NULL);
    if (enable) {
        atomic_fetch_or(&g_fault_mask, mask);
        emit_trace_marker("FAULT_ARMED", mask, 0.0);
        notify_fault_transition();
        if (mask & FAULT_KILL_PRIMARY) {
            emit_trace_marker("PRIMARY_KILLED", atomic_load(&g_seq), 0.0);
            if (should_kill) *should_kill = 1;
        }
    } else {
        atomic_fetch_and(&g_fault_mask, ~mask);
        emit_trace_marker("FAULT_CLEARED", mask, 0.0);
        notify_fault_transition();
    }
    return 1;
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
        int should_kill = 0;
        apply_fault_command(buf, &should_kill);
        if (should_kill) {
            _exit(VERNIER_KILL_EXIT_CODE);
        }
    }
    close(s);
    return NULL;
}

#ifdef __QNX__
/* POSIX io_read handler: `cat /dev/sentinel` prints live JSON telemetry */
static int io_read_handler(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb) {
    iofunc_ocb_t *i_ocb = (iofunc_ocb_t *)ocb;
    int status = iofunc_read_verify(ctp, msg, i_ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    pthread_mutex_lock(&g_telemetry_lock);
    double handler_us = g_last_handler_us;
    double drift      = g_last_drift;
    uint32_t prio     = g_active_priority;
    pthread_mutex_unlock(&g_telemetry_lock);

    uint32_t seq         = atomic_load(&g_seq);
    uint32_t fault_mask  = atomic_load(&g_fault_mask);
    uint32_t reset_epoch = atomic_load(&g_reset_epoch);

    char out[320];
    int total = snprintf(out, sizeof(out),
                         "{\"device\":\"%s\",\"seq\":%u,\"handler_us\":%.2f,\"drift\":%.5f,"
                         "\"priority\":%u,\"fault_mask\":%u,\"reset_epoch\":%u,\"aps_active\":%d}\n",
                         VERNIER_DEVICE_PATH, seq, handler_us, drift,
                         prio, fault_mask, reset_epoch, atomic_load(&g_aps_active));
    if (total < 0) {
        return EIO;
    }
    if ((size_t)total >= sizeof(out)) {
        total = (int)(sizeof(out) - 1);
    }

    if (i_ocb->offset >= total) {
        MsgReply(ctp->rcvid, 0, NULL, 0);
        return _RESMGR_NOREPLY;
    }

    size_t nleft  = (size_t)total - (size_t)i_ocb->offset;
    size_t nbytes = (msg->i.nbytes < nleft) ? msg->i.nbytes : nleft;

    MsgReply(ctp->rcvid, (int)nbytes, out + i_ocb->offset, nbytes);
    i_ocb->offset += (off_t)nbytes;
    if (nbytes > 0) {
        i_ocb->attr->flags |= IOFUNC_ATTR_ATIME;
    }
    return _RESMGR_NOREPLY;
}

/* POSIX io_write handler: `echo "drift on" > /dev/sentinel` etc. injects faults natively */
static int io_write_handler(resmgr_context_t *ctp, io_write_t *msg, RESMGR_OCB_T *ocb) {
    iofunc_ocb_t *i_ocb = (iofunc_ocb_t *)ocb;
    int status = iofunc_write_verify(ctp, msg, i_ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    size_t nbytes = msg->i.nbytes;
    char buf[128];
    size_t to_read = (nbytes < sizeof(buf) - 1) ? nbytes : (sizeof(buf) - 1);
    if (to_read > 0) {
        ssize_t r = resmgr_msgread(ctp, buf, to_read, sizeof(msg->i));
        if (r < 0) {
            return errno;
        }
        buf[r] = '\0';
    } else {
        buf[0] = '\0';
    }

    int should_kill = 0;
    apply_fault_command(buf, &should_kill);

    if (nbytes > 0) {
        i_ocb->attr->flags |= IOFUNC_ATTR_MTIME | IOFUNC_ATTR_CTIME;
    }

    MsgReply(ctp->rcvid, (int)nbytes, NULL, 0);
    if (should_kill) {
        _exit(VERNIER_KILL_EXIT_CODE);
    }
    return _RESMGR_NOREPLY;
}

/* QNX io_notify handler: lets clients select()/ionotify() on fault/reset transitions */
static int io_notify_handler(resmgr_context_t *ctp, io_notify_t *msg, RESMGR_OCB_T *ocb) {
    (void)ocb;
    int trig = _NOTIFY_COND_OUTPUT;
    if (atomic_load(&g_fault_mask) != FAULT_NONE) {
        trig |= _NOTIFY_COND_INPUT | _NOTIFY_COND_OBAND;
    }
    pthread_mutex_lock(&g_notify_lock);
    int rc = iofunc_notify(ctp, msg, g_notify, trig, NULL, NULL);
    pthread_mutex_unlock(&g_notify_lock);
    return rc;
}

static int io_close_ocb_handler(resmgr_context_t *ctp, void *reserved, RESMGR_OCB_T *ocb) {
    pthread_mutex_lock(&g_notify_lock);
    iofunc_notify_remove(ctp, g_notify);
    pthread_mutex_unlock(&g_notify_lock);
    return iofunc_close_ocb_default(ctp, reserved, ocb);
}

/* QNX io_devctl handler: typed DCMD_VERNIER_GET_STATS / SET_FAULT / RESET */
static int io_devctl_handler(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, (iofunc_ocb_t *)ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    int32_t nbytes = 0;
    int should_kill = 0;
    void *data = _DEVCTL_DATA(msg->i);

    switch (msg->i.dcmd) {
    case DCMD_VERNIER_GET_STATS: {
        vernier_stats_t *st = (vernier_stats_t *)data;
        pthread_mutex_lock(&g_telemetry_lock);
        st->last_handler_us = g_last_handler_us;
        st->last_drift      = g_last_drift;
        st->active_priority = g_active_priority;
        pthread_mutex_unlock(&g_telemetry_lock);

        st->seq         = atomic_load(&g_seq);
        st->fault_mask  = atomic_load(&g_fault_mask);
        st->reset_epoch = atomic_load(&g_reset_epoch);
        st->ring_head   = g_shm_ring
                          ? atomic_load_explicit(&g_shm_ring->head, memory_order_acquire)
                          : 0u;
        st->ring_slots  = VERNIER_RING_SLOTS;
        nbytes = (int32_t)sizeof(vernier_stats_t);
        break;
    }
    case DCMD_VERNIER_SET_FAULT: {
        if ((((iofunc_ocb_t *)ocb)->ioflag & _IO_FLAG_WR) == 0) {
            return EACCES;
        }
        if (msg->i.nbytes < sizeof(vernier_fault_msg_t) ||
            ctp->size < (int)(sizeof(msg->i) + sizeof(vernier_fault_msg_t))) {
            return EINVAL;
        }
        const vernier_fault_msg_t *fmsg = (const vernier_fault_msg_t *)data;
        if (fmsg->action == 2u) {
            atomic_store(&g_fault_mask, FAULT_NONE);
            atomic_fetch_add(&g_reset_epoch, 1);
            emit_trace_marker("RESET_LATCH", atomic_load(&g_seq), 0.0);
            notify_fault_transition();
        } else if (fmsg->action == 1u) {
            atomic_fetch_or(&g_fault_mask, fmsg->fault_mask);
            emit_trace_marker("FAULT_ARMED", fmsg->fault_mask, 0.0);
            notify_fault_transition();
            if (fmsg->fault_mask & FAULT_KILL_PRIMARY) {
                emit_trace_marker("PRIMARY_KILLED", atomic_load(&g_seq), 0.0);
                should_kill = 1;
            }
        } else {
            atomic_fetch_and(&g_fault_mask, ~fmsg->fault_mask);
            emit_trace_marker("FAULT_CLEARED", fmsg->fault_mask, 0.0);
            notify_fault_transition();
        }
        break;
    }
    case DCMD_VERNIER_RESET:
        if ((((iofunc_ocb_t *)ocb)->ioflag & _IO_FLAG_WR) == 0) {
            return EACCES;
        }
        atomic_store(&g_fault_mask, FAULT_NONE);
        atomic_fetch_add(&g_reset_epoch, 1);
        emit_trace_marker("RESET_LATCH", atomic_load(&g_seq), 0.0);
        notify_fault_transition();
        break;
    default:
        return ENOSYS;
    }

    memset(&msg->o, 0, sizeof(msg->o));
    msg->o.nbytes = nbytes;
    if (should_kill) {
        SETIOV(ctp->iov, &msg->o, sizeof(msg->o));
        MsgReplyv(ctp->rcvid, EOK, ctp->iov, 1);
        _exit(VERNIER_KILL_EXIT_CODE);
    }
    return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + (size_t)nbytes);
}
static int io_msg_handler(resmgr_context_t *ctp, io_msg_t *msg, RESMGR_OCB_T *ocb) {
    (void)ocb;
    uint16_t subtype = msg->i.subtype;
    uint64_t rx_cyc  = now_cycles();

    if (subtype == VERNIER_MSG_INJECT_FAULT) {
        if ((((iofunc_ocb_t *)ocb)->ioflag & _IO_FLAG_WR) == 0) {
            return EACCES;
        }
        vernier_fault_msg_t fmsg;
        if (resmgr_msgread(ctp, &fmsg, sizeof(fmsg), sizeof(io_msg_t)) < (int)sizeof(fmsg)) {
            return EINVAL;
        }
        if (fmsg.action == 2) {
            atomic_store(&g_fault_mask, FAULT_NONE);
            atomic_fetch_add(&g_reset_epoch, 1);
            emit_trace_marker("RESET_LATCH", atomic_load(&g_seq), 0.0);
            notify_fault_transition();
        } else if (fmsg.action == 1) {
            atomic_fetch_or(&g_fault_mask, fmsg.fault_mask);
            emit_trace_marker("FAULT_ARMED", fmsg.fault_mask, 0.0);
            notify_fault_transition();
            if (fmsg.fault_mask & FAULT_KILL_PRIMARY) {
                emit_trace_marker("PRIMARY_KILLED", atomic_load(&g_seq), 0.0);
                MsgReply(ctp->rcvid, EOK, NULL, 0);
                _exit(VERNIER_KILL_EXIT_CODE); /* Hard abrupt exit so backup peer catches dead primary in µs */
            }
        } else {
            atomic_fetch_and(&g_fault_mask, ~fmsg.fault_mask);
            emit_trace_marker("FAULT_CLEARED", fmsg.fault_mask, 0.0);
            notify_fault_transition();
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
            /* Match this injected sample to the peer by request, even across restarts. */
            char onset[96];
            snprintf(onset, sizeof(onset), "VERNIER:DRIFT_ONSET seq=%u tx=%llu",
                     req.seq, (unsigned long long)req.tx_cycles);
            TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 10, onset);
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
            .active_priority      = VERNIER_PRIMARY_PRIO,
            .rx_cycles            = rx_cyc,
            .reply_cycles         = reply_cyc,
            .expected_heading_rad = expected_heading,
            .measured_drift       = drift
        };

        pthread_mutex_lock(&g_telemetry_lock);
        g_last_handler_us = handler_us;
        g_last_drift      = drift;
        g_active_priority = rep.active_priority;

        /* Publish zero-copy telemetry slot to /vernier_ring (serialized across thread_pool workers) */
        if (g_shm_ring != NULL) {
            uint32_t head = atomic_load_explicit(&g_shm_ring->head, memory_order_relaxed);
            vernier_ring_slot_t *slot = &g_shm_ring->slots[head % VERNIER_RING_SLOTS];
            slot->seq         = req.seq;
            slot->tx_cycles   = now_cycles();
            slot->handler_us  = handler_us;
            slot->drift       = drift;
            slot->fault_mask  = faults;
            slot->reset_epoch = rep.reset_epoch;
            atomic_store_explicit(&g_shm_ring->head, head + 1u, memory_order_release);
        }
        pthread_mutex_unlock(&g_telemetry_lock);

        /* Release the watchdog before formatting diagnostic output or sending UDP. */
        MsgReply(ctp->rcvid, EOK, &rep, sizeof(rep));
        emit_trace_marker(rep.status == 0 ? "COURSE_OK" : "COURSE_DRIFT", req.seq, handler_us);

        char telemetry[320];
        snprintf(telemetry, sizeof(telemetry),
                 "{\"layer\":\"primary\",\"seq\":%u,\"handler_us\":%.2f,\"drift\":%.5f,"
                 "\"priority\":%u,\"fault_mask\":%u,\"status\":%u}\n",
                 req.seq, handler_us, drift, rep.active_priority, faults, rep.status);
        send_udp_telemetry(telemetry);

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

    /* Initialize optional QNX APS partitions BEFORE spawning worker threads
     * so cpu_starvation_worker always sees g_aps_hog_id cleanly. */
    init_aps_partitions();

    pthread_t t_low, t_hog, t_udp;
    pthread_create(&t_low, NULL, low_prio_contender, NULL);
    pthread_create(&t_hog, NULL, cpu_starvation_worker, NULL);
    pthread_create(&t_udp, NULL, udp_fault_listener, NULL);

#ifdef __QNX__
    /* Allow kernel timeouts to unblock synchronous requests even if the
     * primary is paused and cannot process a server-side unblock pulse. */
    int chid = ChannelCreate(_NTO_CHF_DISCONNECT | _NTO_CHF_COID_DISCONNECT);
    dispatch_t *dpp = chid < 0 ? NULL : dispatch_create_channel(chid, 0);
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
    io_funcs.read      = io_read_handler;
    io_funcs.write     = io_write_handler;
    io_funcs.msg       = io_msg_handler;
    io_funcs.devctl    = io_devctl_handler;
    io_funcs.notify    = io_notify_handler;
    io_funcs.close_ocb = io_close_ocb_handler;
    iofunc_attr_init(&attr, S_IFNAM | 0666, 0, 0);
    IOFUNC_NOTIFY_INIT(g_notify);

    int id = resmgr_attach(dpp, &resmgr_attr, VERNIER_DEVICE_PATH,
                           _FTYPE_ANY, 0, &connect_funcs, &io_funcs, &attr);
    if (id == -1) {
        perror("resmgr_attach(/dev/sentinel)");
        return EXIT_FAILURE;
    }

    /* Create lock-free SPSC shared memory ring BEFORE procmgr_ability() locks pathspace. */
    init_shm_ring();

    /* Least-privilege QNX 8.0 sandboxing: lock out further pathspace mutations
     * after /dev/sentinel attach while retaining priority & trace abilities. */
    if (procmgr_ability(0,
            PROCMGR_ADN_ROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_PRIORITY,
            PROCMGR_ADN_ROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_TRACE,
            PROCMGR_ADN_ROOT | PROCMGR_AOP_DENY  | PROCMGR_AID_PATHSPACE,
            PROCMGR_ADN_ROOT | PROCMGR_AOP_LOCK  | PROCMGR_AID_PATHSPACE,
            PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_PRIORITY,
            PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_TRACE,
            PROCMGR_AID_EOL) == -1) {
        fprintf(stderr, "[VERNIER] procmgr_ability warning: %s\n", strerror(errno));
    }

    printf("[VERNIER] Primary Resource Manager active at %s (ClockCycles=%llu Hz, host=%s:%d, shm=%s)\n",
           VERNIER_DEVICE_PATH, (unsigned long long)g_cycles_per_sec, host_ip,
           VERNIER_TELEMETRY_PORT, g_shm_ring ? VERNIER_SHM_NAME : "disabled");
    emit_trace_marker("SENTINEL_BOOT", 0, 0.0);

    /* Multi-core QNX thread pool dispatcher (lo=2, hi=4, max=6, inc=1) */
    thread_pool_attr_t pool_attr;
    memset(&pool_attr, 0, sizeof(pool_attr));
    pool_attr.handle        = dpp;
    pool_attr.context_alloc = dispatch_context_alloc;
    pool_attr.block_func    = dispatch_block;
    pool_attr.unblock_func  = dispatch_unblock;
    pool_attr.handler_func  = dispatch_handler;
    pool_attr.context_free  = dispatch_context_free;
    pool_attr.lo_water      = 2;
    pool_attr.hi_water      = 4;
    pool_attr.maximum       = 6;
    pool_attr.increment     = 1;
    pool_attr.tid_name      = "sentinel_worker";

    thread_pool_t *tpp = thread_pool_create(&pool_attr, 0);
    if (!tpp) {
        perror("thread_pool_create");
        return EXIT_FAILURE;
    }
    if (thread_pool_start(tpp) == -1) {
        perror("thread_pool_start");
        thread_pool_destroy(tpp);
        return EXIT_FAILURE;
    }

    while (atomic_load(&g_running)) {
        usleep(50000);
    }
    thread_pool_destroy(tpp);
#else
    printf("[VERNIER] Host preview build — compile with `npm run qnx:build` for QNX 8.0 /dev/sentinel.\n");
#endif

    if (g_shm_ring != NULL) {
        munmap(g_shm_ring, sizeof(vernier_shm_ring_t));
        g_shm_ring = NULL;
    }
    if (g_shm_fd >= 0) {
        close(g_shm_fd);
        g_shm_fd = -1;
    }

    atomic_store(&g_running, 0);
    pthread_join(t_low, NULL);
    pthread_join(t_hog, NULL);
    return EXIT_SUCCESS;
}
