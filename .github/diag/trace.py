# Temporary: writes down once a second what the device shows and what the app sends.
p = "tests/e2e/desktop.mjs"
s = open(p).read()
a = "  const device = watch(await pad.newPage(), 'device');\n"
assert s.count(a) == 1
s = s.replace(a, a + """  const { appendFileSync } = await import('node:fs');
  let was = '';
  setInterval(async () => {
    const v = await playing(device).catch((e) => e.message.slice(0, 60));
    const d = await host.evaluate(() => window.xrraEngine.data.devices.map((x) => [x.path, x.sent])).catch((e) => e.message.slice(0, 60));
    const now = JSON.stringify([v && [v.w, v.h, v.frames], d]);
    if (now !== was) appendFileSync('/tmp/trace.log', `${new Date().toISOString().slice(11, 19)} ${now.slice(0, 420)}\\n`);
    was = now;
  }, 1000).unref();
""")
open(p, "w").write(s)
