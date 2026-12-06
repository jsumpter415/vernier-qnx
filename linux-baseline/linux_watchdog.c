/*
 * VERNIER Linux Baseline — POSIX CFS/EEVDF Watchdog & Course-Check Peer
 *
 * Apples-to-apples Linux counterpart to QNX 8.0 sentinel_resmgr + backup_watchdog:
 *   - Exact 500µs course-check cadence with synchronous local IPC round-trip
 *     (AF_UNIX SOCK_DGRAM socketpair between watchdog and course-check worker)
 *   - CLOCK_MONOTONIC microsecond RTT measurement
 *   - Default Linux CFS/EEVDF scheduling (SCHED_OTHER) — no real-time preemption
 *   - CPU starvation burner threads controlled via UDP :48004
 *     ("cpu on", "cpu off", "reset")
 *   - Streams JSON telemetry at ~40 Hz to <host>:48003
 */

#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <errno.h>
#include <math.h>
#include <netdb.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define VERNIER_DEFAULT_HOST        "127.0.0.1"
#define VERNIER_DEFAULT_PORT        "48003"
#define VERNIER_CONTROL_PORT        48004
#define VERNIER_CYCLE_PERIOD_US     500
#define VERNIER_REPORT_INTERVAL_NS  30000000ULL /* 30 ms (~33 Hz) */
#define VERNIER_DRIFT_LIMIT         0.015
#define VERNIER_MAX_BURNERS         32

typedef struct {
    uint32_t seq;
    double   heading_rad;
    double   velocity_mps;
    uint32_t checksum;
} linux_course_req_t;

typedef struct {
    uint32_t seq;
    uint32_t status;
    double   measured_drift;
} linux_course_rep_t;

static atomic_int g_running    = 1;
static atomic_int g_cpu_starve = 0;
static volatile uint64_t g_hog_sink = 0;

static pthread_mutex_t g_burner_mtx  = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_burner_cond = PTHREAD_COND_INITIALIZER;

static inline uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static inline uint32_t compute_checksum(uint32_t seq, double heading, double velocity) {
    uint32_t h = (uint32_t)(int32_t)(heading * 100000.0);
    uint32_t v = (uint32_t)(int32_t)(velocity * 1000.0);
    return (seq * 2654435761u) ^ (h * 40503u) ^ (v * 12289u);
}

static void handle_signal(int sig) {
    (void)sig;
    atomic_store(&g_running, 0);
}

static void set_cpu_starve(int enable) {
    pthread_mutex_lock(&g_burner_mtx);
    atomic_store(&g_cpu_starve, enable ? 1 : 0);
    pthread_cond_broadcast(&g_burner_cond);
    pthread_mutex_unlock(&g_burner_mtx);
}

/* Course-check worker thread (SCHED_OTHER) — mirrors QNX /dev/sentinel handler */
static void *course_worker_thread(void *arg) {
    int fd = *(int *)arg;
    linux_course_req_t req;

    while (atomic_load(&g_running)) {
        ssize_t n = recv(fd, &req, sizeof(req), 0);
        if (n <= 0) {
            if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) {
                continue;
            }
            break;
        }
        if ((size_t)n < sizeof(req)) {
            continue;
        }

        uint32_t expected_cksum = compute_checksum(req.seq, req.heading_rad, req.velocity_mps);
        double expected_heading = sin((double)req.seq * 0.04) * 0.5;
        double drift = fabs(req.heading_rad - expected_heading);

        linux_course_rep_t rep;
        rep.seq = req.seq;
        rep.measured_drift = drift;
        rep.status = (req.checksum != expected_cksum) ? 2u : (drift > VERNIER_DRIFT_LIMIT ? 1u : 0u);

        if (send(fd, &rep, sizeof(rep), 0) < 0 && errno != EINTR) {
            break;
        }
    }
    return NULL;
}

/* CPU starvation burner thread (SCHED_OTHER) — contends under Linux CFS/EEVDF */
static void *cpu_burner_thread(void *arg) {
    (void)arg;
    uint64_t acc = 0x9e3779b97f4a7c15ULL;

    while (atomic_load(&g_running)) {
        if (!atomic_load(&g_cpu_starve)) {
            pthread_mutex_lock(&g_burner_mtx);
            while (atomic_load(&g_running) && !atomic_load(&g_cpu_starve)) {
                struct timespec ts;
                clock_gettime(CLOCK_REALTIME, &ts);
                ts.tv_nsec += 100000000L; /* 100 ms wake check for clean shutdown */
                if (ts.tv_nsec >= 1000000000L) {
                    ts.tv_sec += 1;
                    ts.tv_nsec -= 1000000000L;
                }
                pthread_cond_timedwait(&g_burner_cond, &g_burner_mtx, &ts);
            }
            pthread_mutex_unlock(&g_burner_mtx);
            continue;
        }

        /* Tight compute burst to saturate Linux CFS/EEVDF runqueues */
        for (int i = 0; i < 200000; i++) {
            acc ^= (acc << 13);
            acc ^= (acc >> 7);
            acc ^= (acc << 17);
            acc += 17u;
        }
        g_hog_sink = acc;
    }
    return NULL;
}

/* UDP fault-control listener (:48004) accepting "cpu on", "cpu off", "reset" */
static void *udp_control_listener(void *arg) {
    (void)arg;
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    if (s < 0) {
        perror("[LINUX-BASELINE] control socket");
        return NULL;
    }

    int opt = 1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct timeval tv;
    tv.tv_sec = 0;
    tv.tv_usec = 200000; /* 200 ms timeout for clean SIGINT exit */
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons(VERNIER_CONTROL_PORT);

    if (bind(s, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("[LINUX-BASELINE] bind :48004");
        close(s);
        return NULL;
    }

    char buf[64];
    while (atomic_load(&g_running)) {
        ssize_t n = recv(s, buf, sizeof(buf) - 1, 0);
        if (n <= 0) {
            continue;
        }
        buf[n] = '\0';

        if (strncmp(buf, "reset", 5) == 0) {
            set_cpu_starve(0);
            fprintf(stdout, "[LINUX-BASELINE] Command: reset -> cpu_starve=0\n");
            fflush(stdout);
        } else if (strncmp(buf, "cpu", 3) == 0) {
            int enable = (strstr(buf, "off") == NULL);
            set_cpu_starve(enable);
            fprintf(stdout, "[LINUX-BASELINE] Command: cpu %s -> cpu_starve=%d\n",
                    enable ? "on" : "off", enable);
            fflush(stdout);
        }
    }

    close(s);
    return NULL;
}

static int resolve_telemetry_target(const char *host, const char *port,
                                    struct sockaddr_storage *out_addr,
                                    socklen_t *out_len) {
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_DGRAM;

    struct addrinfo *res = NULL;
    int rc = getaddrinfo(host, port, &hints, &res);
    if (rc != 0 || res == NULL) {
        fprintf(stderr, "[LINUX-BASELINE] Failed to resolve %s:%s: %s\n",
                host, port, gai_strerror(rc));
        return -1;
    }

    memcpy(out_addr, res->ai_addr, res->ai_addrlen);
    *out_len = res->ai_addrlen;
    freeaddrinfo(res);
    return 0;
}

int main(int argc, char **argv) {
    const char *host = (argc > 1) ? argv[1] : VERNIER_DEFAULT_HOST;
    const char *port = (argc > 2) ? argv[2] : VERNIER_DEFAULT_PORT;

    signal(SIGINT, handle_signal);
    signal(SIGTERM, handle_signal);
    signal(SIGPIPE, SIG_IGN);

    struct sockaddr_storage target_addr;
    socklen_t target_len = 0;
    if (resolve_telemetry_target(host, port, &target_addr, &target_len) != 0) {
        return EXIT_FAILURE;
    }

    int udp_sock = socket(AF_INET, SOCK_DGRAM, 0);
    if (udp_sock < 0) {
        perror("[LINUX-BASELINE] telemetry socket");
        return EXIT_FAILURE;
    }

    int sv[2];
    if (socketpair(AF_UNIX, SOCK_DGRAM, 0, sv) != 0) {
        perror("[LINUX-BASELINE] socketpair");
        close(udp_sock);
        return EXIT_FAILURE;
    }

    struct timeval ipc_tv;
    ipc_tv.tv_sec = 0;
    ipc_tv.tv_usec = 200000;
    setsockopt(sv[0], SOL_SOCKET, SO_RCVTIMEO, &ipc_tv, sizeof(ipc_tv));
    setsockopt(sv[1], SOL_SOCKET, SO_RCVTIMEO, &ipc_tv, sizeof(ipc_tv));

    long nprocs = sysconf(_SC_NPROCESSORS_ONLN);
    if (nprocs < 1) nprocs = 2;
    int num_burners = (int)(nprocs * 4);
    if (num_burners < 4) num_burners = 4;
    if (num_burners > VERNIER_MAX_BURNERS) num_burners = VERNIER_MAX_BURNERS;

    pthread_t t_worker;
    pthread_t t_ctrl;
    pthread_t t_burners[VERNIER_MAX_BURNERS];

    if (pthread_create(&t_worker, NULL, course_worker_thread, &sv[1]) != 0) {
        perror("[LINUX-BASELINE] pthread_create worker");
        close(sv[0]);
        close(sv[1]);
        close(udp_sock);
        return EXIT_FAILURE;
    }
    if (pthread_create(&t_ctrl, NULL, udp_control_listener, NULL) != 0) {
        perror("[LINUX-BASELINE] pthread_create control");
        atomic_store(&g_running, 0);
        pthread_join(t_worker, NULL);
        close(sv[0]);
        close(sv[1]);
        close(udp_sock);
        return EXIT_FAILURE;
    }
    for (int i = 0; i < num_burners; i++) {
        if (pthread_create(&t_burners[i], NULL, cpu_burner_thread, NULL) != 0) {
            num_burners = i;
            break;
        }
    }

    fprintf(stdout,
            "[LINUX-BASELINE] Armed under Linux CFS/EEVDF (cadence=%uµs, target=%s:%s, ctrl=:%d, burners=%d)\n",
            VERNIER_CYCLE_PERIOD_US, host, port, VERNIER_CONTROL_PORT, num_burners);
    fflush(stdout);

    uint32_t seq = 0;
    double window_max_rtt_us = 0.0;
    uint64_t last_report_ns = now_ns();

    struct timespec sleep_ts;
    sleep_ts.tv_sec = 0;
    sleep_ts.tv_nsec = VERNIER_CYCLE_PERIOD_US * 1000L;

    while (atomic_load(&g_running)) {
        seq++;
        double heading = sin((double)seq * 0.04) * 0.5;
        linux_course_req_t req = {
            .seq = seq,
            .heading_rad = heading,
            .velocity_mps = 12.5,
            .checksum = compute_checksum(seq, heading, 12.5)
        };
        linux_course_rep_t rep;

        uint64_t t0 = now_ns();
        if (send(sv[0], &req, sizeof(req), 0) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        ssize_t rn = recv(sv[0], &rep, sizeof(rep), 0);
        uint64_t t1 = now_ns();

        if (rn <= 0) {
            if (!atomic_load(&g_running)) break;
            continue;
        }

        double rtt_us = (double)(t1 - t0) / 1000.0;
        if (rtt_us > window_max_rtt_us) {
            window_max_rtt_us = rtt_us;
        }

        if (t1 - last_report_ns >= VERNIER_REPORT_INTERVAL_NS) {
            int starve = atomic_load(&g_cpu_starve);
            char telemetry[256];
            int len = snprintf(
                telemetry, sizeof(telemetry),
                "{\"layer\":\"linux_baseline\",\"seq\":%u,\"rtt_us\":%.2f,"
                "\"cpu_starve\":%d,\"scheduler\":\"linux_cfs\"}\n",
                seq, window_max_rtt_us, starve);
            if (len > 0) {
                sendto(udp_sock, telemetry, (size_t)len, 0,
                       (struct sockaddr *)&target_addr, target_len);
            }
            window_max_rtt_us = 0.0;
            last_report_ns = t1;
        }

        nanosleep(&sleep_ts, NULL);
    }

    atomic_store(&g_running, 0);
    set_cpu_starve(0);
    shutdown(sv[0], SHUT_RDWR);
    shutdown(sv[1], SHUT_RDWR);

    pthread_join(t_worker, NULL);
    pthread_join(t_ctrl, NULL);
    for (int i = 0; i < num_burners; i++) {
        pthread_join(t_burners[i], NULL);
    }

    close(sv[0]);
    close(sv[1]);
    close(udp_sock);
    return EXIT_SUCCESS;
}
