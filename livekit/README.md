# Video server for meetings (LiveKit)

`livekit/bin/livekit-server.exe` (v1.14.1, not in git) carries sound and video. The HRMS server starts it by itself when `LIVEKIT_URL` is this computer. Its messages are in `livekit/livekit.log`.

New computer: download LiveKit from https://github.com/livekit/livekit/releases and put `livekit-server.exe` (Linux: `livekit-server`) in `livekit/bin`.

## Settings in `.env`

| Name | Meaning |
| --- | --- |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Shared by both servers. The secret needs 32 characters or more. |
| `LIVEKIT_URL` | Where the HRMS server reaches it. Default `http://127.0.0.1:7880`. |
| `LIVEKIT_PUBLIC_URL` | Where browsers and phones reach it. Empty: port 7880 of the address they use for the API. |
| `LIVEKIT_NODE_IP` | Public IP address of a server on the internet. |
| `PORTAL_URL` | Website address used in the invitation links. |
| `MEETING_TIMEZONE` | Time zone in emails. Default `Asia/Kolkata`. |

## Going online

Browsers allow the camera only on `https` pages (and `localhost`), and an `https` page only connects to `wss`.

1. Set `LIVEKIT_PUBLIC_URL=wss://<api address>/socket.io/livekit`. The HRMS server passes the connection on, so nginx needs no change as long as it passes websockets under `/socket.io/`.
2. Set `LIVEKIT_NODE_IP` to the public IP address of the server.
3. Open TCP 7881 and UDP 7882 in the firewall. Without them people are thrown out about 15 seconds after joining ("could not establish pc connection"). Check from another network: `Test-NetConnection <server> -Port 7881` must say True. A cloud provider can have a second firewall in its own control panel.

Or use LiveKit Cloud: set its address, key and secret, and add the webhook `https://<api address>/api/meetings/webhook` in its dashboard.

## When the connection breaks

The HRMS server checks LiveKit every 10 seconds and starts it again when it stopped. The apps then ask `POST /api/meetings/room/<code>/rejoin` for a new ticket and come back by themselves, for up to 3 minutes. People who left or were removed are refused there. Put the server online before the website and the phone app: older servers do not know this address.
