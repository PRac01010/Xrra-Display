"""A bad network cable: carries packets between this machine and a network namespace, badly.

    bad-link.py NAME HOST_IP DEVICE_IP

Everything started inside the namespace NAME has this link as its only way out. Settings arrive as JSON lines
on stdin, for example {"loss": 0.03, "delay": 5}. "stats" is answered on stdout. The end of stdin ends it.
Uses only the standard library, because kernels without netem cannot do this themselves.
"""

import fcntl
import json
import os
import random
import select
import struct
import subprocess
import sys
import time

TUNSETIFF = 0x400454CA
IFF_TUN = 0x0001
IFF_NO_PI = 0x1000
UDP = 17

name, host_ip, device_ip = sys.argv[1:4]


def ip(*args, check=True):
    subprocess.run(["ip", *args], check=check, stderr=None if check else subprocess.DEVNULL)


def tun(ifname):
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH22x", ifname.encode(), IFF_TUN | IFF_NO_PI))
    return fd


class Way:
    """One direction."""

    def __init__(self, out):
        self.out = out
        self.queue = []
        # When the last byte accepted so far has left the slow part, and when it arrives.
        self.sent_at = 0.0
        self.arrives = 0.0
        self.count = {"packets": 0, "bytes": 0, "udp": 0, "tcp": 0, "lost": 0, "full": 0, "blocked": 0}


settings = {
    "loss": 0.0,  # share of packets that vanish
    "delay": 0.0,  # ms each way
    "jitter": 0.0,  # up to this many ms more, never out of order
    "rate": 0.0,  # Mbit/s, 0 for no limit
    "queue": 250.0,  # ms of packets that wait for the rate before more are dropped
    "hold": [],  # [shortest, longest] ms during which nothing passes, then everything at once
    "every": [],  # [shortest, longest] ms from one hold to the next
    "down": False,
    "udp": True,
}

ip("netns", "add", name)
here, there = f"{name}0", f"{name}1"
try:
    a, b = tun(here), tun(there)
    ip("link", "set", there, "netns", name)
    ip("addr", "add", f"{host_ip}/24", "dev", here)
    ip("link", "set", here, "up")
    ip("-n", name, "addr", "add", f"{device_ip}/24", "dev", there)
    ip("-n", name, "link", "set", "lo", "up")
    ip("-n", name, "link", "set", there, "up")
    ip("-n", name, "route", "add", "default", "dev", there)
    # Android and Windows wait twice as long before every further attempt to connect. New Linux kernels do not.
    ip("netns", "exec", name, "sh", "-c", "echo 0 > /proc/sys/net/ipv4/tcp_syn_linear_timeouts", check=False)
    try:
        os.nice(-10)
    except OSError:
        pass

    ways = {a: Way(b), b: Way(a)}
    hold_from = hold_until = 0.0
    commands = b""
    print("ready", flush=True)

    def accept(way, packet, now):
        count = way.count
        count["packets"] += 1
        count["bytes"] += len(packet)
        proto = packet[9] if packet[0] >> 4 == 4 else packet[6]
        if proto == UDP:
            count["udp"] += 1
            if not settings["udp"]:
                count["blocked"] += 1
                return
        elif proto == 6:
            count["tcp"] += 1
        if settings["down"] or random.random() < settings["loss"]:
            count["lost"] += 1
            return
        leaves = now
        if settings["rate"]:
            leaves = max(now, way.sent_at) + len(packet) * 8 / (settings["rate"] * 1e6)
            if leaves - now > settings["queue"] / 1000:
                count["full"] += 1
                return
            way.sent_at = leaves
        at = leaves + (settings["delay"] + random.random() * settings["jitter"]) / 1000
        way.arrives = max(way.arrives, at)
        way.queue.append((way.arrives, packet))

    while True:
        now = time.monotonic()
        if settings["hold"] and now >= hold_until and now >= hold_from:
            hold_until = now + random.uniform(*settings["hold"]) / 1000
            hold_from = now + random.uniform(*settings["every"]) / 1000
        held = settings["hold"] and now < hold_until
        wake = now + 1
        if settings["hold"]:
            wake = hold_until if held else hold_from
        for way in ways.values():
            sent = 0
            if not held:
                for at, packet in way.queue:
                    if at > now:
                        wake = min(wake, at)
                        break
                    sent += 1
                    try:
                        os.write(way.out, packet)
                    except OSError:
                        pass  # The other side's queue is full, or its address is changing.
            del way.queue[:sent]
        ready, _, _ = select.select([a, b, 0], [], [], max(0, wake - time.monotonic()))
        now = time.monotonic()
        for fd in ready:
            if fd != 0:
                try:
                    for _ in range(64):
                        accept(ways[fd], os.read(fd, 65536), now)
                except BlockingIOError:
                    pass
                continue
            data = os.read(0, 65536)
            if not data:
                raise SystemExit
            *lines, commands = (commands + data).split(b"\n")
            for line in lines:
                if line == b"stats":
                    print(json.dumps({"up": ways[b].count, "down": ways[a].count}), flush=True)
                else:
                    settings.update(json.loads(line))
                    hold_from = hold_until = 0.0
finally:
    ip("netns", "del", name, check=False)
