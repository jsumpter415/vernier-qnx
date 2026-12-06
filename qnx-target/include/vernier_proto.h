#ifndef VERNIER_PROTO_H
#define VERNIER_PROTO_H

#include <stdatomic.h>
#include <stdint.h>

#ifdef __QNX__
#include <devctl.h>
#include <sys/iomsg.h>
#include <sys/neutrino.h>
#define VERNIER_MSG_BASE          (_IO_MAX + 100)
#define VERNIER_PULSE_FAILOVER    (_PULSE_CODE_MINAVAIL + 1)
#define VERNIER_PULSE_DEADLINE    (_PULSE_CODE_MINAVAIL + 2)
#define VERNIER_PULSE_DRIFT       (_PULSE_CODE_MINAVAIL + 3)
#else
#define VERNIER_MSG_BASE          0x0200
#define VERNIER_PULSE_FAILOVER    1
#define VERNIER_PULSE_DEADLINE    2
#define VERNIER_PULSE_DRIFT       3
#endif

#define VERNIER_DEVICE_PATH       "/dev/sentinel"
#define VERNIER_CHANNEL_NAME      "vernier_watchdog_peer"
#define VERNIER_SHM_NAME          "/vernier_ring"
#define VERNIER_RING_SLOTS        64u

/* Hard real-time microsecond SLA contract */
#define VERNIER_CYCLE_PERIOD_US   500u   /* 2 kHz mutual-check cadence */
#define VERNIER_SLA_DEADLINE_US   250u   /* Max allowed IPC round-trip before failover */
#define VERNIER_DRIFT_LIMIT       0.015  /* Max allowed normalized course deviation */

/* Default QEMU user-mode host bridge address for live UDP telemetry */
#define VERNIER_DEFAULT_HOST_IP   "10.0.2.2"
#define VERNIER_TELEMETRY_PORT    48001

/* SCHED_FIFO real-time priority hierarchy */
#define VERNIER_PRIMARY_PRIO      30
#define VERNIER_BACKUP_PRIO       40
#define VERNIER_PHOENIX_PRIO      45

/* Abrupt exit code emitted on KILL PRIMARY to trigger Phoenix supervisor respawn */
#define VERNIER_KILL_EXIT_CODE    99

/* Message subtypes for /dev/sentinel IPC */
typedef enum {
    VERNIER_MSG_COURSE_CHECK = VERNIER_MSG_BASE + 1,
    VERNIER_MSG_HEARTBEAT    = VERNIER_MSG_BASE + 2,
    VERNIER_MSG_INJECT_FAULT = VERNIER_MSG_BASE + 3,
    VERNIER_MSG_RESET_LATCH  = VERNIER_MSG_BASE + 4
} vernier_msg_type_t;

/* Fault-injection flags matching the VERNIER Left Control Bay switches */
typedef enum {
    FAULT_NONE               = 0x00,
    FAULT_CPU_STARVATION     = 0x01,
    FAULT_PRIORITY_INVERSION = 0x02,
    FAULT_COURSE_DRIFT       = 0x04,
    FAULT_KILL_PRIMARY       = 0x08
} vernier_fault_mask_t;

/* Course-check request exchanged via QNX MsgSend / MsgReceive / MsgReply */
typedef struct {
    uint16_t type;
    uint16_t flags;
    uint32_t seq;
    uint64_t tx_cycles;
    double   heading_rad;
    double   velocity_mps;
    uint32_t checksum;
} vernier_course_msg_t;

/* Reply carrying microsecond verification proof */
typedef struct {
    uint32_t seq;
    uint32_t status;         /* 0 = NOMINAL, 1 = DRIFT, 2 = CHECKSUM_FAIL */
    uint32_t reset_epoch;    /* Incremented on reset so backup peer clears latch */
    uint32_t active_priority;
    uint64_t rx_cycles;
    uint64_t reply_cycles;
    double   expected_heading_rad;
    double   measured_drift;
} vernier_course_reply_t;

/* Fault-injection IPC control message */
typedef struct {
    uint16_t type;
    uint16_t action;         /* 1 = enable fault, 0 = clear fault, 2 = reset latch */
    uint32_t fault_mask;
} vernier_fault_msg_t;

/* Typed resource manager telemetry snapshot returned by DCMD_VERNIER_GET_STATS */
typedef struct {
    uint32_t seq;
    uint32_t fault_mask;
    uint32_t reset_epoch;
    uint32_t active_priority;
    uint32_t ring_head;
    uint32_t ring_slots;
    double   last_handler_us;
    double   last_drift;
} vernier_stats_t;

/* Cache-line-aligned lock-free SPSC shared memory ring (/vernier_ring) */
typedef struct {
    uint32_t seq;
    uint32_t fault_mask;
    uint32_t reset_epoch;
    uint32_t _pad;
    uint64_t tx_cycles;
    double   handler_us;
    double   drift;
} vernier_ring_slot_t;

typedef struct {
    _Alignas(64) _Atomic uint32_t head;
    _Atomic uint32_t generation; /* Incremented on primary respawn so consumer discards stale slots */
    _Alignas(64) _Atomic uint32_t tail;
    _Alignas(64) vernier_ring_slot_t slots[VERNIER_RING_SLOTS];
} vernier_shm_ring_t;

/* QNX devctl() command codes for /dev/sentinel */
#ifdef __QNX__
#define DCMD_VERNIER_GET_STATS    __DIOF(_DCMD_MISC, 1, vernier_stats_t)
#define DCMD_VERNIER_SET_FAULT    __DIOT(_DCMD_MISC, 2, vernier_fault_msg_t)
#define DCMD_VERNIER_RESET        __DION(_DCMD_MISC, 3)
#else
#define DCMD_VERNIER_GET_STATS    0x1001
#define DCMD_VERNIER_SET_FAULT    0x1002
#define DCMD_VERNIER_RESET        0x1003
#endif

static inline uint32_t vernier_compute_checksum(uint32_t seq, double heading, double velocity) {
    uint64_t h = (uint64_t)(int64_t)(heading * 100000.0);
    uint64_t v = (uint64_t)(int64_t)(velocity * 100000.0);
    return (uint32_t)((seq * 2654435761u) ^ (h * 0x9e3779b9u) ^ (v * 0x85ebca6bu));
}

#endif /* VERNIER_PROTO_H */
