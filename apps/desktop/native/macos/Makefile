ARCHS ?= arm64 x86_64
MIN ?= 13.0
FLAGS = $(foreach a,$(ARCHS),-arch $(a)) -mmacosx-version-min=$(MIN) -O2 -fobjc-arc -fmodules -Wall -Wextra -Werror
FRAMEWORKS = -framework AppKit -framework ApplicationServices -framework IOKit

all: dist/xrra-helper

dist/xrra-helper: $(wildcard src/*.m src/*.h) Makefile
	mkdir -p dist
	xcrun clang $(FLAGS) $(FRAMEWORKS) $(wildcard src/*.m) -o $@
	codesign --force --sign - --identifier dev.xrra.helper $@

# Test only: a window that reports every event it receives.
dist/event-sink: test/event-sink.m Makefile
	mkdir -p dist
	xcrun clang $(FLAGS) $(FRAMEWORKS) test/event-sink.m -o $@
	codesign --force --sign - --identifier dev.xrra.event-sink $@

clean:
	rm -rf dist

.PHONY: all clean
