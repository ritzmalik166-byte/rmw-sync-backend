/**
 * Sound and video of meetings: a LiveKit server (livekit.io, open source, self hosted or cloud).
 * Everybody sends one stream to it and it passes the right quality on to each person, so a meeting stays smooth with many people.
 * It also enforces what the owner decides: a person without the right to send sound, camera or screen cannot, whatever their app does.
 */
import { AccessToken, DataPacket_Kind, RoomServiceClient, TrackSource, WebhookReceiver } from "livekit-server-sdk";

const env = (k) => String(process.env[k] ?? "").trim();
export const mediaConfigured = () => Boolean(env("LIVEKIT_API_KEY") && env("LIVEKIT_API_SECRET"));
/** Address this server uses to control the media server. */
export const controlUrl = () => (env("LIVEKIT_URL") || "http://127.0.0.1:7880").replace(/^ws/, "http").replace(/\/+$/, "");
/** Address browsers and phones connect to. Without LIVEKIT_PUBLIC_URL: the same computer as this server, which is only right on a local network. */
export const publicUrl = (hostname) => env("LIVEKIT_PUBLIC_URL") || `ws://${hostname}:7880`;

let service = null;
const rooms = () => (service ??= new RoomServiceClient(controlUrl(), env("LIVEKIT_API_KEY"), env("LIVEKIT_API_SECRET")));

const isMissing = (e) => e?.code === "not_found" || e?.status === 404 || /not found|does not exist/i.test(e?.message ?? "");
/** The person or the room may be gone already: then there is nothing left to do. */
async function ifThere(work) {
  try { return await work(); } catch (e) { if (isMissing(e)) return null; throw e; }
}

function permissionOf(member) {
  const all = member.is_owner;
  const sources = [
    ...(all || !member.mic_locked ? [TrackSource.MICROPHONE] : []),
    ...(all || !member.cam_locked ? [TrackSource.CAMERA] : []),
    ...(all || member.screen === "yes" ? [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] : []),
  ];
  // LiveKit reads an empty list as "everything", so nothing allowed has to be said with canPublish
  return { canPublish: sources.length > 0, canPublishSources: sources };
}

/** Lets one person into one room. Short lived: it is only used to connect. */
export async function ticket(code, member) {
  const token = new AccessToken(env("LIVEKIT_API_KEY"), env("LIVEKIT_API_SECRET"), { identity: String(member.user_id), name: member.name, ttl: "3m" });
  // chat, hands and files go through our own API, so nobody can pretend to be the server
  token.addGrant({ room: code, roomJoin: true, canSubscribe: true, canPublishData: false, canUpdateOwnMetadata: false, ...permissionOf(member) });
  return token.toJwt();
}

export const applyPermission = (code, member) => ifThere(() => rooms().updateParticipant(code, String(member.user_id), {
  permission: { canSubscribe: true, canPublishData: false, canUpdateMetadata: false, ...permissionOf(member) },
}));

const SOURCE = { mic: [TrackSource.MICROPHONE], cam: [TrackSource.CAMERA] };
/** Switches the microphone or camera off once; the person may switch it on again. */
export async function switchOff(code, userId, what) {
  const person = await ifThere(() => rooms().getParticipant(code, String(userId)));
  for (const t of person?.tracks ?? []) if (SOURCE[what].includes(t.source) && !t.muted) await ifThere(() => rooms().mutePublishedTrack(code, String(userId), t.sid, true));
}
/** Disconnects somebody and makes the tickets they already have useless; joining again gives a new one. */
export const putOut = (code, userId) => ifThere(() => rooms().removeParticipant(code, String(userId), { revokeTokenTs: BigInt(Math.floor(Date.now() / 1000)) }));
/** Rooms are only made here (livekit.yaml: auto_create is off), so an old ticket cannot bring an ended meeting back to life. */
export const openRoom = (code) => rooms().createRoom({ name: code, emptyTimeout: 300, departureTimeout: 60 });
export const closeRoom = (code) => ifThere(() => rooms().deleteRoom(code));
export const present = async (code) => ((await ifThere(() => rooms().listParticipants(code))) ?? []).map((p) => Number(p.identity));

/** Tells everybody in the room (or only `to`) that something changed. It is saved already, so a problem here never fails the request: the apps also load everything again after a lost connection. */
export const tell = (code, payload, to) => rooms().sendData(code, new TextEncoder().encode(JSON.stringify(payload)), DataPacket_Kind.RELIABLE, {
  topic: "meeting", ...(to ? { destinationIdentities: to.map(String) } : {}),
}).catch((e) => { if (!isMissing(e)) console.error("[meetings] could not tell the room:", e.message); });

/** Checks that a webhook really comes from the media server. */
export const readWebhook = (body, auth) => new WebhookReceiver(env("LIVEKIT_API_KEY"), env("LIVEKIT_API_SECRET")).receive(body, auth);
