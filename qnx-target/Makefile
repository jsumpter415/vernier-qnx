ARCH ?= aarch64le
QCC  ?= qcc
BUILD_DIR = build/$(ARCH)

ifeq ($(ARCH),aarch64le)
  QNX_TARGET_FLAGS = -Vgcc_ntoaarch64le
else
  QNX_TARGET_FLAGS = -Vgcc_ntox86_64
endif

CFLAGS = -O2 -Wall -Wextra -Iinclude
LDFLAGS = -lm -lsocket

.PHONY: all qnx clean

all: qnx

qnx: $(BUILD_DIR)/sentinel_resmgr $(BUILD_DIR)/backup_watchdog $(BUILD_DIR)/phoenix_supervisor $(BUILD_DIR)/vernier-fault

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BUILD_DIR)/sentinel_resmgr: src/sentinel_resmgr.c include/vernier_proto.h | $(BUILD_DIR)
	$(QCC) $(QNX_TARGET_FLAGS) $(CFLAGS) -o $@ $< $(LDFLAGS)

$(BUILD_DIR)/backup_watchdog: src/backup_watchdog.c include/vernier_proto.h | $(BUILD_DIR)
	$(QCC) $(QNX_TARGET_FLAGS) $(CFLAGS) -o $@ $< $(LDFLAGS)

$(BUILD_DIR)/phoenix_supervisor: src/phoenix_supervisor.c include/vernier_proto.h | $(BUILD_DIR)
	$(QCC) $(QNX_TARGET_FLAGS) $(CFLAGS) -o $@ $< $(LDFLAGS)

$(BUILD_DIR)/vernier-fault: src/fault_injector.c include/vernier_proto.h | $(BUILD_DIR)
	$(QCC) $(QNX_TARGET_FLAGS) $(CFLAGS) -o $@ $< $(LDFLAGS)

clean:
	rm -rf build
