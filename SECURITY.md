# Security

Xrra Display shows what is on your computer and lets a device control it. This page says what protects that, and what does not.

## In short

- Pictures, sound and input go directly from the computer to the device, encrypted. No server of ours or anyone else's sees them. There is no account and no telemetry.
- A device gets in with a one-time code that you show it, or after you compare six digits and press Allow.
- The page that the desktop app serves on your own network is plain http. Use the desktop app only on networks you trust. See [Known limits](#known-limits).

## How a device gets in

**By scanning.** The code holds a random 256-bit secret after the `#` of the address, a part that browsers never send to a server. It works for one device and for about ten minutes.

**By typing the address.** Both sides show six digits calculated from the keys they exchanged. Someone in between would cause different digits. Such requests are only taken while **Add a screen** is open and the window is visible, only one is shown at a time, and after a few tries both the computer and the device allow only about one every three seconds, so matching digits cannot be searched for. **Only press Allow if the digits match.**

**Coming back.** At pairing each device receives a secret of its own. A page added to the Home Screen carries a one-time key that works for seven days. **Remove** in the app deletes the secrets and ends the connection.

A page that knows its computer accepts no other. If another one answers at its address or under its name, that one gets nothing. The page says so and keeps looking for its own computer. It pairs with the other one only after you tap **Pair with it**. If you neither installed the app again nor changed computers, do not tap it.

## What is protected how

| What                                | Protection                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pairing and control messages        | X25519 with new keys each time, the shared secret mixed in, HKDF-SHA256, then XSalsa20-Poly1305 with counters against replay                                                                           |
| Picture, sound and input, direct    | WebRTC (DTLS-SRTP). The certificate fingerprints travel inside the sealed messages, so nobody in between can put themselves there                                                                      |
| Picture without a direct connection | The same sealed messages, passed on by the desktop app itself on your network. A public relay refuses to carry pictures, and the desktop app sends none to a relay on the internet, whatever it offers |
| The app's own window                | Runs in Chromium's sandbox without access to files or programs, and only loads its own pages                                                                                                           |

A relay, including <https://xrra-display.vercel.app>, sees IP addresses, room names and sealed messages. It can refuse to pass them on, but it cannot read them. Its page is a different matter: whoever runs a web app decides what code it serves, so you trust the person who deployed the copy you use.

## What is stored

On the computer, in the app's settings folder: the list of devices with their names, settings and secrets, readable only by your user account but not encrypted. Anyone who can read your files can copy it and connect as one of your devices. One-time keys for the Home Screen that have not been used yet are in the same file and stop working after seven days. On the device, in the browser's storage for the page: its secret, and the name and lasting address of the computer. Pictures are never stored.

To find its devices again, the app also remembers:

- this computer's last ten network addresses, on any network, and its name ending in `.local`
- the last 20 networks on which a device was let in, each as the name of the network adapter and the first three parts of the address, such as `Wi-Fi 192.168.1`
- where the monitor of each device stood on the desktop, for up to 50 devices, until you remove the device

## Known limits

- **The page on your own network is not encrypted.** Browsers accept no certificate for an address on a home network without a frightening warning. Someone who can change traffic on that network, not merely listen, could replace the page itself before it starts and so take part in the session. Answering in place of the computer when the page is opened or reloaded is one way to do that. A page that is already open notices another computer. At home this takes a break-in to your router or another computer on the network. In hotels, cafés and shared offices, do not use it. The deployed web app uses https and does not have this limit, but it can only copy a screen.
- **A paired device can do what you can do** while it is connected: see the screen it shows, and click and type anywhere. Remove devices that you no longer have.
- **The computer may not lock itself.** While a device shows a picture, and for the time set in the app after it disappears, the computer does not turn its screen off, so a lock that waits for that does not come. Lock it yourself before you walk away: Windows key and L on Windows, Control, Command and Q on a Mac.
- **The Windows installer opens the firewall for the app,** for incoming TCP and UDP connections from the same local network. This holds on every network the PC joins, because Windows 11 calls most home networks public. It also removes older incoming rules for the app, among them any that block it. Whoever connects still has to be let in as described above, but on a network you do not trust, quit the app. Removing the app removes the rules.
- **The Windows driver is signed on your own PC** with a certificate made for that purpose, whose private key is deleted right after. Installing it needs administrator rights and adds that certificate to the trusted ones of that PC. Uninstalling removes it.
- **Parsec's monitor driver** is used on Windows when ours is not included. It is a program of another company that runs with full rights, and you trust them with that. The app downloads it from Parsec only when you click, never runs a file whose SHA-256 differs from the one it knows, and keeps the file locked between that check and the start. Windows then shows Parsec as the publisher, before you agree. Where Parsec's version 0.45 does not start, its older version 0.41 follows in the same way, and Windows asks again.
- **The setup scripts** fetch Node.js from nodejs.org and compare it with the SHA-256 published there. The parts of the app come from npm, and Electron from its releases on GitHub, in the versions that `package-lock.json` names. The tools that pack the app and make the installer come from the electron-builder project on GitHub and are compared with the SHA-256 values in its npm package.
- **On Wayland, the system's own dialog decides which screen a device shows.** The app does not learn which one was picked. If you pick your main screen for a device that should be an extra one, the device shows your main screen.
- **The Mac app is not signed by a registered developer**, so macOS cannot tell you who made it. Only use one that you built or that comes from someone you trust.
- Nobody independent has reviewed this program.

## Work under confidentiality

Because nothing leaves your network, the program adds no third party that would see your documents. That is a description of how it is built, not legal advice on what your profession or your clients require.

## Reporting a problem

Please report a weakness privately to the owner of this repository, not in a public issue.
