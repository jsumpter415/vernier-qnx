ifeq ($(origin CC),default)
  CC := gcc
endif
CFLAGS := -O2 -Wall -Wextra -std=gnu11 -pthread
LDFLAGS := -pthread -lm
BUILD_DIR := build
TARGET := $(BUILD_DIR)/linux_watchdog

.PHONY: all clean

all: $(TARGET)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(TARGET): linux_watchdog.c | $(BUILD_DIR)
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS)

clean:
	rm -rf $(BUILD_DIR)
