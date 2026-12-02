import type * as Y from "yjs";

/*
 * Keeps one Yjs document in step between the tutor and the student.
 *
 * Two transports run side by side:
 *  - WebRTC via Trystero, which pairs browsers through public Nostr relays so
 *    the static site needs no server of its own.
 *  - BroadcastChannel, which links tabs in the same browser instantly (handy
 *    for previewing the student view next to the tutor view).
 *
 * Both speak the same two-step Yjs handshake: on meeting a peer, send our
 * state vector; on receiving one, reply with the diff the peer is missing.
 * After that, every local update is forwarded. Yjs ignores duplicates, so it
 * is safe for an update to arrive over both transports.
 */

export type PeerTransport = "webrtc" | "browser" | "none";

export type PeerSyncStatus = {
  peers: number;
  transport: PeerTransport;
};

export type PeerSync = {
  destroy: () => void;
  /** Ephemeral state (cursor, who is typing). Never stored in the document. */
  sendPresence: (presence: Presence) => void;
};

export type Presence = {
  role: "tutor" | "student";
  documentId: string;
  page: number;
  x: number;
  y: number;
  visible: boolean;
  editingTextId: string | null;
};

type YModule = typeof Y;

type SyncOptions = {
  roomCode: string;
  useWebrtc?: boolean;
  useBroadcast?: boolean;
  onPeers: (status: PeerSyncStatus) => void;
  onProblem?: (message: string) => void;
  onPresence?: (presence: Presence, peerKey: string) => void;
  onPresenceGone?: (peerKey: string) => void;
};

const MESSAGE_STATE_VECTOR = 0;
const MESSAGE_UPDATE = 1;
const RTC_ORIGIN = Symbol("tutoring-webrtc");
const BROADCAST_ORIGIN = Symbol("tutoring-broadcast");
const APP_ID = "arafatrais.github.io/tutoring";

type BroadcastMessage = {
  from: string;
  to?: string;
  kind: "hello" | "bye" | "sv" | "update" | "presence";
  data?: Uint8Array;
  presence?: Presence;
};

function frame(type: number, payload: Uint8Array) {
  const message = new Uint8Array(payload.length + 1);
  message[0] = type;
  message.set(payload, 1);
  return message;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export async function createPeerSync(
  YLib: YModule,
  doc: Y.Doc,
  {
    roomCode,
    useWebrtc = true,
    useBroadcast = true,
    onPeers,
    onProblem,
    onPresence,
    onPresenceGone,
  }: SyncOptions,
): Promise<PeerSync> {
  const debug =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("debug");
  const log = (...args: unknown[]) => {
    if (debug) console.info("[tutoring-sync]", new Date().toISOString().slice(11, 23), ...args);
  };
  const selfId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const rtcPeers = new Set<string>();
  const broadcastPeers = new Set<string>();
  const cleanups: Array<() => void> = [];
  let destroyed = false;

  const emitPeers = () => {
    if (destroyed) return;
    const peers = Math.max(rtcPeers.size, broadcastPeers.size);
    onPeers({
      peers,
      transport:
        rtcPeers.size > 0 ? "webrtc" : broadcastPeers.size > 0 ? "browser" : "none",
    });
  };

  let sendRtc: ((message: Uint8Array, target?: string) => void) | null = null;
  let sendBroadcast: ((message: BroadcastMessage) => void) | null = null;
  let sendRtcPresence: ((presence: Presence) => void) | null = null;

  const handleDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== RTC_ORIGIN && rtcPeers.size > 0) {
      sendRtc?.(frame(MESSAGE_UPDATE, update));
    }
    if (origin !== BROADCAST_ORIGIN && broadcastPeers.size > 0) {
      sendBroadcast?.({ from: selfId, kind: "update", data: update });
    }
  };
  doc.on("update", handleDocUpdate);
  cleanups.push(() => doc.off("update", handleDocUpdate));

  if (useBroadcast && typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(`arafatrais-tutoring-${roomCode}`);
    sendBroadcast = (message) => {
      try {
        channel.postMessage(message);
      } catch {
        // A closed channel simply stops relaying.
      }
    };
    channel.onmessage = (event: MessageEvent<BroadcastMessage>) => {
      const message = event.data;
      if (!message || message.from === selfId) return;
      if (message.to && message.to !== selfId) return;

      if (message.kind === "hello") {
        const known = broadcastPeers.has(message.from);
        broadcastPeers.add(message.from);
        if (!known) {
          sendBroadcast?.({ from: selfId, to: message.from, kind: "hello" });
        }
        sendBroadcast?.({
          from: selfId,
          to: message.from,
          kind: "sv",
          data: YLib.encodeStateVector(doc),
        });
        emitPeers();
        return;
      }
      if (message.kind === "bye") {
        broadcastPeers.delete(message.from);
        onPresenceGone?.(`bc:${message.from}`);
        emitPeers();
        return;
      }
      if (message.kind === "presence" && message.presence) {
        // The same person can arrive over both transports; WebRTC wins when
        // present, so ignore browser-channel presence while it is connected.
        if (rtcPeers.size === 0) onPresence?.(message.presence, `bc:${message.from}`);
        return;
      }
      if (message.kind === "sv" && message.data) {
        sendBroadcast?.({
          from: selfId,
          to: message.from,
          kind: "update",
          data: YLib.encodeStateAsUpdate(doc, message.data),
        });
        return;
      }
      if (message.kind === "update" && message.data) {
        YLib.applyUpdate(doc, message.data, BROADCAST_ORIGIN);
      }
    };
    const sayBye = () => sendBroadcast?.({ from: selfId, kind: "bye" });
    window.addEventListener("pagehide", sayBye);
    sendBroadcast({ from: selfId, kind: "hello" });
    cleanups.push(() => {
      window.removeEventListener("pagehide", sayBye);
      sayBye();
      channel.close();
    });
  }

  if (useWebrtc) {
    try {
      const { joinRoom } = await import("trystero");
      const roomCleanups: Array<() => void> = [];
      let lastJoinAt = 0;

      const leaveRtc = () => {
        roomCleanups.splice(0).reverse().forEach((cleanup) => cleanup());
        if (rtcPeers.size > 0) {
          rtcPeers.clear();
          emitPeers();
        }
      };

      const joinRtc = () => {
        if (destroyed) return;
        leaveRtc();
        lastJoinAt = Date.now();
        log("joining pairing room");
        const room = joinRoom(
          {
            appId: APP_ID,
            password: roomCode,
            identity: "none",
            maxUsers: 6,
          },
          roomCode,
        );
        const channel = room.makeAction<Uint8Array>("yjs");
        const presenceChannel = room.makeAction<Presence>("presence");
        sendRtcPresence = (presence) => {
          void presenceChannel.send(presence).catch(() => undefined);
        };
        roomCleanups.push(
          presenceChannel.onMessage((presence, { peerId }) => {
            onPresence?.(presence, `rtc:${peerId}`);
          }),
        );
        if (debug) (window as unknown as { __tutoringRoom?: unknown }).__tutoringRoom = room;
        sendRtc = (message, target) => {
          void channel
            .send(message, target ? { target } : undefined)
            .catch(() => undefined);
        };

        roomCleanups.push(
          room.onPeerJoin(({ peerId }) => {
            log("peer joined", peerId);
            rtcPeers.add(peerId);
            emitPeers();
            sendRtc?.(frame(MESSAGE_STATE_VECTOR, YLib.encodeStateVector(doc)), peerId);
          }),
        );
        roomCleanups.push(
          room.onPeerLeave(({ peerId }) => {
            log("peer left", peerId);
            rtcPeers.delete(peerId);
            onPresenceGone?.(`rtc:${peerId}`);
            emitPeers();
          }),
        );
        roomCleanups.push(
          channel.onMessage((data, { peerId }) => {
            const bytes = toBytes(data);
            if (!bytes || bytes.length === 0) return;
            const payload = bytes.subarray(1);
            if (bytes[0] === MESSAGE_STATE_VECTOR) {
              sendRtc?.(
                frame(MESSAGE_UPDATE, YLib.encodeStateAsUpdate(doc, payload)),
                peerId,
              );
            } else if (bytes[0] === MESSAGE_UPDATE) {
              YLib.applyUpdate(doc, payload, RTC_ORIGIN);
            }
          }),
        );
        roomCleanups.push(
          room.onError((error) => {
            log("error", error.code, error.message);
            if (error.code === "relay-failed") {
              onProblem?.("Could not reach the pairing relays. Check the internet connection.");
            } else if (error.code === "peer-connect-failed") {
              onProblem?.(
                "Found the other person but a direct connection failed. Try another network, or turn off a VPN.",
              );
            } else if (error.code === "room-full") {
              onProblem?.("This session is full.");
            }
          }),
        );
        roomCleanups.push(() => void room.leave().catch(() => undefined));
      };

      // A tab in the background is throttled hard enough that its WebRTC
      // link can drop and discovery stalls. Rejoin when it comes back into
      // view, and every so often while nobody is connected.
      const rejoinIfAlone = (minimumGapMs: number) => {
        if (destroyed || rtcPeers.size > 0) return;
        if (document.visibilityState !== "visible") return;
        if (Date.now() - lastJoinAt < minimumGapMs) return;
        joinRtc();
      };
      const handleVisibility = () => rejoinIfAlone(3000);
      const handleOnline = () => rejoinIfAlone(0);
      document.addEventListener("visibilitychange", handleVisibility);
      window.addEventListener("online", handleOnline);
      const watchdog = window.setInterval(() => rejoinIfAlone(20000), 5000);
      cleanups.push(() => {
        window.clearInterval(watchdog);
        document.removeEventListener("visibilitychange", handleVisibility);
        window.removeEventListener("online", handleOnline);
        leaveRtc();
      });

      joinRtc();
    } catch {
      onProblem?.("Live pairing could not start in this browser.");
    }
  }

  emitPeers();

  return {
    sendPresence: (presence) => {
      if (rtcPeers.size > 0) sendRtcPresence?.(presence);
      if (broadcastPeers.size > 0) {
        sendBroadcast?.({ from: selfId, kind: "presence", presence });
      }
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      cleanups.splice(0).reverse().forEach((cleanup) => cleanup());
    },
  };
}
