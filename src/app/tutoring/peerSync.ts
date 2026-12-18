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
  /** Re-run the handshake with everyone, fetching anything we are missing. */
  resync: () => void;
  /**
   * Ask peers for a file (a PDF) by id. Arrives through `onFile`; missing
   * pieces are re-requested until it is complete.
   */
  requestFile: (fileId: string) => void;
};

export type Presence = {
  role: "tutor" | "student";
  documentId: string;
  page: number;
  x: number;
  y: number;
  visible: boolean;
  editingTextId: string | null;
  /** Which tutor device sent it; students leave it out. */
  device?: "main" | "second";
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
  /** Progress (0–1) of a large incoming transfer such as a PDF; null when idle. */
  onTransferProgress?: (progress: number | null) => void;
  /** Supply a file a peer asked for, or null if we do not have it. */
  getFile?: (fileId: string) => Blob | null | undefined;
  onFileProgress?: (fileId: string, progress: number | null) => void;
  onFile?: (fileId: string, file: Blob) => void;
};

/*
 * Files travel outside the Yjs document, as numbered pieces the receiver
 * can re-request individually. A dropped piece costs one piece, not the file.
 */
const FILE_PART_BYTES = 12 * 1024;
const FILE_RETRY_MS = 8000;

type FileRequest = { fileId: string; missing: number[] | null };

type WantedFile = {
  parts: Array<Uint8Array | undefined> | null;
  received: number;
  lastAt: number;
};

function encodeFilePart(fileId: string, index: number, total: number, body: Uint8Array) {
  const id = new TextEncoder().encode(fileId);
  const message = new Uint8Array(3 + id.length + 8 + body.length);
  const view = new DataView(message.buffer);
  message[0] = 1;
  view.setUint16(1, id.length);
  message.set(id, 3);
  view.setUint32(3 + id.length, index);
  view.setUint32(7 + id.length, total);
  message.set(body, 11 + id.length);
  return message;
}

function decodeFilePart(message: Uint8Array) {
  if (message.length < 11 || message[0] !== 1) return null;
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  const idLength = view.getUint16(1);
  if (message.length < 11 + idLength) return null;
  const fileId = new TextDecoder().decode(message.subarray(3, 3 + idLength));
  const index = view.getUint32(3 + idLength);
  const total = view.getUint32(7 + idLength);
  if (total === 0 || index >= total) return null;
  return { fileId, index, total, body: message.slice(11 + idLength) };
}

const MESSAGE_STATE_VECTOR = 0;
const MESSAGE_UPDATE = 1;
// Large messages (a PDF inside the first sync can be tens of MB) are split
// into parts. Trystero drops any single message that takes over two minutes,
// which a big file on a slow connection easily does, and the failure is silent.
const MESSAGE_PART = 2;
// Trystero sends messages up to 16 KB inline; anything larger goes through a
// separate bulk protocol (offer, permission, wide chunks) that failed between
// some real devices (notably iPad Safari) while small messages kept working.
// So every message stays inline: big ones are split into 12 KB parts.
const PART_BYTES = 12 * 1024;
const PART_HEADER = 13;
const STALLED_TRANSFER_MS = 20000;
/** Marks a change that arrived over WebRTC, and from which peer. */
class RtcOrigin {
  constructor(readonly peerId: string) {}
}
const BROADCAST_ORIGIN = Symbol("tutoring-broadcast");
const APP_ID = "arafatrais.github.io/tutoring";

type BroadcastMessage = {
  from: string;
  to?: string;
  kind: "hello" | "bye" | "sv" | "update" | "presence" | "file-req" | "file-data";
  data?: Uint8Array;
  presence?: Presence;
  fileId?: string;
  file?: Blob;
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

/*
 * A link can stop carrying messages while the browser still calls it
 * connected (Wi-Fi changes, an iPad that slept). Everyone sends something at
 * least every 5 seconds, so silence, or a peer that stays behind although we
 * keep sending, means the link is dead and has to be made again.
 */
const CHECK_MS = 2000;
const SILENT_MS = 11000;
const BEHIND_MS = 25000;
/** After waking up, how long a peer has to answer before the link is remade. */
const PROBE_MS = 5000;
/** How long a remade link may take before the whole room is joined again. */
const RELINK_MS = 12000;

type LinkHealth = {
  heardAt: number;
  /** Since when the peer has been missing our changes without catching up. */
  behindSince: number | null;
  lastVector: string;
  probedAt: number | null;
  /** Large sends under way; a peer is expected to be behind during one. */
  sending: number;
};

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
    onTransferProgress,
    getFile,
    onFileProgress,
    onFile,
  }: SyncOptions,
): Promise<PeerSync> {
  const debug =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("debug");
  const log = (...args: unknown[]) => {
    if (!debug) return;
    const line = `${new Date().toISOString().slice(11, 19)} ${args.map(String).join(" ")}`;
    console.info("[tutoring-sync]", line);
    // Also shown on screen (see the debug panel), since iPad has no console.
    window.dispatchEvent(new CustomEvent("tutoring-sync-log", { detail: line }));
  };
  if (debug) (window as unknown as { __tutoringDoc?: unknown }).__tutoringDoc = doc;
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
    if (rtcPeers.size > 0) {
      if (origin instanceof RtcOrigin) {
        // Pass on what one peer sent to everyone else. With three devices
        // (two tutor screens and a student) a direct link can drop while the
        // others stay up; relaying keeps every device complete. Yjs only
        // reports an update that changed something, so a copy arriving by a
        // second route stops there instead of bouncing around.
        rtcPeers.forEach((peerId) => {
          if (peerId !== origin.peerId) sendRtc?.(frame(MESSAGE_UPDATE, update), peerId);
        });
      } else {
        sendRtc?.(frame(MESSAGE_UPDATE, update));
      }
    }
    if (origin !== BROADCAST_ORIGIN && broadcastPeers.size > 0) {
      sendBroadcast?.({ from: selfId, kind: "update", data: update });
    }
  };
  doc.on("update", handleDocUpdate);
  cleanups.push(() => doc.off("update", handleDocUpdate));

  const wantedFiles = new Map<string, WantedFile>();
  let sendFileRequest: ((request: FileRequest, target?: string) => void) | null = null;

  const missingParts = (wanted: WantedFile) => {
    if (!wanted.parts) return null;
    // A plain loop: forEach skips the empty slots, which are what we need.
    const missing: number[] = [];
    for (let index = 0; index < wanted.parts.length && missing.length < 4000; index += 1) {
      if (!wanted.parts[index]) missing.push(index);
    }
    return missing;
  };

  const askForFile = (fileId: string, target?: string) => {
    const wanted = wantedFiles.get(fileId);
    if (!wanted) return;
    wanted.lastAt = Date.now();
    log("requesting file", fileId, wanted.parts ? `${missingParts(wanted)?.length} parts missing` : "all");
    sendFileRequest?.({ fileId, missing: missingParts(wanted) }, target);
    sendBroadcast?.({ from: selfId, kind: "file-req", fileId });
  };

  const completeFile = (fileId: string, file: Blob) => {
    if (!wantedFiles.has(fileId)) return;
    wantedFiles.delete(fileId);
    onFileProgress?.(fileId, null);
    log("file complete", fileId, file.size, "bytes");
    onFile?.(fileId, file);
  };

  const receiveFilePart = (message: Uint8Array) => {
    const part = decodeFilePart(message);
    if (!part) {
      log("could not read a file piece of", message.length, "bytes");
      return;
    }
    const wanted = wantedFiles.get(part.fileId);
    if (!wanted) return;
    if (wanted.received === 0) log("first piece received", part.index + 1, "of", part.total);
    if (!wanted.parts || wanted.parts.length !== part.total) {
      wanted.parts = new Array(part.total);
      wanted.received = 0;
    }
    if (!wanted.parts[part.index]) {
      wanted.parts[part.index] = part.body;
      wanted.received += 1;
    }
    wanted.lastAt = Date.now();
    if (wanted.received < part.total) {
      onFileProgress?.(part.fileId, wanted.received / part.total);
      return;
    }
    completeFile(
      part.fileId,
      new Blob(wanted.parts as BlobPart[], { type: "application/pdf" }),
    );
  };

  // Re-ask for pieces that stopped arriving.
  const fileWatchdog = window.setInterval(() => {
    const now = Date.now();
    wantedFiles.forEach((wanted, fileId) => {
      if (now - wanted.lastAt >= FILE_RETRY_MS) askForFile(fileId);
    });
  }, 2000);
  cleanups.push(() => window.clearInterval(fileWatchdog));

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
      if (message.kind === "file-req" && message.fileId) {
        const file = getFile?.(message.fileId);
        if (file) {
          sendBroadcast?.({
            from: selfId,
            to: message.from,
            kind: "file-data",
            fileId: message.fileId,
            file,
          });
        }
        return;
      }
      if (message.kind === "file-data" && message.fileId && message.file) {
        completeFile(message.fileId, message.file);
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
        links.clear();
        closeLink = null;
        if (rtcPeers.size > 0) {
          rtcPeers.forEach((peerId) => onPresenceGone?.(`rtc:${peerId}`));
          rtcPeers.clear();
          emitPeers();
        }
      };

      type Incoming = { parts: Array<Uint8Array | undefined>; received: number; lastAt: number };
      const incoming = new Map<string, Incoming>();
      let nextTransferId = 1;

      let lastGapRequestAt = 0;
      const links = new Map<string, LinkHealth>();
      /** Links dropped here and not back yet, with when they were dropped. */
      const relinking = new Map<string, number>();
      let closeLink: ((peerId: string) => void) | null = null;

      const heardFrom = (peerId: string) => {
        const link = links.get(peerId);
        if (!link) return;
        link.heardAt = Date.now();
        link.probedAt = null;
      };

      /** Compare what a peer says it has with what we have. */
      const notePeerVector = (peerId: string, vector: Uint8Array) => {
        const link = links.get(peerId);
        if (!link) return;
        const theirs = YLib.decodeStateVector(vector);
        let behind = false;
        YLib.decodeStateVector(YLib.encodeStateVector(doc)).forEach((clock, client) => {
          if ((theirs.get(client) ?? 0) < clock) behind = true;
        });
        const text = vector.join();
        if (!behind) link.behindSince = null;
        else if (link.behindSince === null || link.lastVector !== text) link.behindSince = Date.now();
        link.lastVector = text;
      };

      const probe = () => {
        const vector = YLib.encodeStateVector(doc);
        links.forEach((link, peerId) => {
          link.heardAt = Date.now();
          link.behindSince = null;
          link.probedAt = Date.now();
          // Always answered, by older versions of the board too.
          sendRtc?.(frame(MESSAGE_STATE_VECTOR, vector), peerId);
        });
      };

      const dropLink = (peerId: string, reason: string) => {
        log("link is dead, making it again:", peerId.slice(0, 6), reason);
        relinking.set(peerId, Date.now());
        links.delete(peerId);
        rtcPeers.delete(peerId);
        onPresenceGone?.(`rtc:${peerId}`);
        emitPeers();
        closeLink?.(peerId);
      };

      let lastCheckAt = Date.now();
      const linkCheck = window.setInterval(() => {
        const now = Date.now();
        const slept = now - lastCheckAt > CHECK_MS * 4;
        lastCheckAt = now;
        if (slept) {
          // This device was asleep, so silence says nothing about the others.
          probe();
          return;
        }
        [...links].forEach(([peerId, link]) => {
          if (link.probedAt !== null && now - link.probedAt > PROBE_MS) dropLink(peerId, "no answer after waking");
          else if (now - link.heardAt > SILENT_MS) dropLink(peerId, "silent");
          else if (link.behindSince !== null && link.sending === 0 && now - link.behindSince > BEHIND_MS) {
            dropLink(peerId, "not receiving our changes");
          }
        });
        // Not back by itself and nobody else here: join the room afresh, as a
        // page refresh would. While others are connected they pass changes on,
        // so their links are left alone.
        let stuck = false;
        relinking.forEach((droppedAt) => {
          if (now - droppedAt > RELINK_MS) stuck = true;
        });
        if (stuck) {
          relinking.clear();
          if (rtcPeers.size === 0 && document.visibilityState === "visible" && now - lastJoinAt > RELINK_MS) joinRtc();
        }
      }, CHECK_MS);
      cleanups.push(() => window.clearInterval(linkCheck));

      // Cheap anti-entropy: compare state vectors now and then, so any
      // update lost in transit is filled in even if nothing else changes.
      const antiEntropy = window.setInterval(() => {
        if (rtcPeers.size === 0) return;
        const vector = YLib.encodeStateVector(doc);
        rtcPeers.forEach((peerId) => sendRtc?.(frame(MESSAGE_STATE_VECTOR, vector), peerId));
      }, 5000);
      cleanups.push(() => window.clearInterval(antiEntropy));

      const reportProgress = () => {
        let received = 0;
        let total = 0;
        incoming.forEach((transfer) => {
          received += transfer.received;
          total += transfer.parts.length;
        });
        onTransferProgress?.(total > 0 ? received / total : null);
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
        closeLink = (peerId) => {
          try {
            room.getPeers()[peerId]?.connection?.close();
          } catch {
            // Already gone; joining again covers the rest.
          }
        };
        const channel = room.makeAction<Uint8Array>("yjs");
        const fileRequests = room.makeAction<FileRequest>("file-req");
        const fileParts = room.makeAction<Uint8Array>("file");
        sendFileRequest = (request, target) => {
          if (rtcPeers.size === 0) {
            log("no one connected yet; will ask when they join");
            return;
          }
          void fileRequests
            .send(request, target ? { target } : undefined)
            .catch((error: unknown) => log("request failed:", error instanceof Error ? error.message : error));
        };
        // One upload per peer and file; a newer request replaces an older one.
        const uploads = new Map<string, number>();
        roomCleanups.push(() => uploads.clear());
        roomCleanups.push(
          fileRequests.onMessage((request, { peerId }) => {
            if (!request || typeof request.fileId !== "string") return;
            const file = getFile?.(request.fileId);
            log("file request from", peerId.slice(0, 6), request.fileId.slice(-8), file ? `have ${file.size} B` : "NOT FOUND here");
            if (!file) return;
            const key = `${peerId}:${request.fileId}`;
            const token = (uploads.get(key) ?? 0) + 1;
            uploads.set(key, token);
            const total = Math.max(1, Math.ceil(file.size / FILE_PART_BYTES));
            const indices = Array.isArray(request.missing)
              ? request.missing.filter((index) => Number.isInteger(index) && index >= 0 && index < total)
              : Array.from({ length: total }, (_, index) => index);
            log("sending file", request.fileId, indices.length, "of", total, "parts to", peerId);
            const link = links.get(peerId);
            if (link) link.sending += 1;
            void (async () => {
              for (const index of indices) {
                if (destroyed || uploads.get(key) !== token || !rtcPeers.has(peerId)) return;
                const body = new Uint8Array(
                  await file
                    .slice(index * FILE_PART_BYTES, (index + 1) * FILE_PART_BYTES)
                    .arrayBuffer(),
                );
                await fileParts
                  .send(encodeFilePart(request.fileId, index, total, body), { target: peerId })
                  .catch((error: unknown) => {
                    if (index === indices[0]) log("send failed:", error instanceof Error ? error.message : error);
                  });
                if (index === indices[0]) log("first piece sent");
              }
              log("finished sending", indices.length, "pieces");
              if (uploads.get(key) === token) uploads.delete(key);
            })().finally(() => {
              if (!link) return;
              link.sending -= 1;
              link.behindSince = null;
            });
          }),
        );
        roomCleanups.push(
          fileParts.onMessage((data, { peerId }) => {
            heardFrom(peerId);
            const bytes = toBytes(data);
            if (!bytes) {
              log("file piece in unexpected format:", Object.prototype.toString.call(data));
              return;
            }
            receiveFilePart(bytes);
          }),
        );
        const presenceChannel = room.makeAction<Presence>("presence");
        sendRtcPresence = (presence) => {
          void presenceChannel.send(presence).catch(() => undefined);
        };
        roomCleanups.push(
          presenceChannel.onMessage((presence, { peerId }) => {
            heardFrom(peerId);
            onPresence?.(presence, `rtc:${peerId}`);
          }),
        );
        if (debug) (window as unknown as { __tutoringRoom?: unknown }).__tutoringRoom = room;
        const sendRaw = (message: Uint8Array, target?: string) =>
          channel.send(message, target ? { target } : undefined).catch(() => undefined);
        // Peers a large catch-up is on its way to. Asked again meanwhile (every
        // few seconds, while they are still behind), a second full copy would
        // share the link with the first, and on a slow link the copies pile up
        // and none of them ever arrives.
        // Peer -> when the last piece went out (a stuck send stops counting).
        const catchingUp = new Map<string, number>();
        const isCatchingUp = (peerId: string) => {
          const at = catchingUp.get(peerId);
          return at !== undefined && Date.now() - at < STALLED_TRANSFER_MS;
        };
        sendRtc = (message, target) => {
          if (message.length <= PART_BYTES) {
            void sendRaw(message, target);
            return;
          }
          const transferId = nextTransferId++;
          const total = Math.ceil(message.length / PART_BYTES);
          log("sending in parts", message.length, "bytes", total, "parts");
          const busy = [...links].filter(([peerId]) => !target || peerId === target).map(([, link]) => link);
          busy.forEach((link) => (link.sending += 1));
          if (target) catchingUp.set(target, Date.now());
          void (async () => {
            for (let index = 0; index < total; index += 1) {
              if (destroyed) return;
              const body = message.subarray(index * PART_BYTES, (index + 1) * PART_BYTES);
              const part = new Uint8Array(PART_HEADER + body.length);
              const view = new DataView(part.buffer);
              part[0] = MESSAGE_PART;
              view.setUint32(1, transferId);
              view.setUint32(5, index);
              view.setUint32(9, total);
              part.set(body, PART_HEADER);
              // One at a time, so a slow link is never asked to buffer the whole
              // file. A piece the link could not take is tried again: a gap
              // would waste the whole transfer.
              let sent = false;
              for (let attempt = 0; attempt < 3 && !sent && !destroyed; attempt += 1) {
                sent = await channel.send(part, target ? { target } : undefined).then(
                  () => true,
                  () => false,
                );
              }
              if (!sent) {
                log("gave up sending in parts at", index, "of", total);
                return;
              }
              if (target) catchingUp.set(target, Date.now());
            }
          })().finally(() => {
            if (target) catchingUp.delete(target);
            busy.forEach((link) => {
              link.sending -= 1;
              link.behindSince = null;
            });
          });
        };

        const handleFrame = (bytes: Uint8Array, peerId: string) => {
          const payload = bytes.subarray(1);
          if (bytes[0] === MESSAGE_STATE_VECTOR) {
            notePeerVector(peerId, payload);
            const update = frame(MESSAGE_UPDATE, YLib.encodeStateAsUpdate(doc, payload));
            // Already on its way: they will ask again once it has arrived.
            if (update.length > PART_BYTES && isCatchingUp(peerId)) return;
            sendRtc?.(update, peerId);
          } else if (bytes[0] === MESSAGE_UPDATE) {
            YLib.applyUpdate(doc, payload, new RtcOrigin(peerId));
            // Yjs holds back changes that arrive after one it never got. If
            // that happens, ask straight away for everything we are missing.
            const store = (doc as unknown as { store: { pendingStructs: unknown; pendingDs: unknown } }).store;
            if ((store.pendingStructs || store.pendingDs) && Date.now() - lastGapRequestAt > 3000) {
              lastGapRequestAt = Date.now();
              log("missing an earlier update; resyncing with", peerId);
              sendRtc?.(frame(MESSAGE_STATE_VECTOR, YLib.encodeStateVector(doc)), peerId);
            }
          } else if (bytes[0] === MESSAGE_PART && bytes.length > PART_HEADER) {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const transferId = view.getUint32(1);
            const index = view.getUint32(5);
            const total = view.getUint32(9);
            if (total === 0 || index >= total || total > 100000) return;
            const key = `${peerId}:${transferId}`;
            let transfer = incoming.get(key);
            if (!transfer) {
              transfer = { parts: new Array(total), received: 0, lastAt: Date.now() };
              incoming.set(key, transfer);
            }
            if (!transfer.parts[index]) {
              transfer.parts[index] = bytes.slice(PART_HEADER);
              transfer.received += 1;
            }
            transfer.lastAt = Date.now();
            if (transfer.received < total) {
              reportProgress();
              return;
            }
            incoming.delete(key);
            reportProgress();
            const length = transfer.parts.reduce((sum, part) => sum + (part?.length ?? 0), 0);
            const whole = new Uint8Array(length);
            let offset = 0;
            transfer.parts.forEach((part) => {
              if (!part) return;
              whole.set(part, offset);
              offset += part.length;
            });
            log("received", length, "bytes in", total, "parts");
            if (whole[0] !== MESSAGE_PART) handleFrame(whole, peerId);
          }
        };

        roomCleanups.push(
          room.onPeerJoin(({ peerId }) => {
            log("peer joined", peerId);
            rtcPeers.add(peerId);
            relinking.delete(peerId);
            links.set(peerId, { heardAt: Date.now(), behindSince: null, lastVector: "", probedAt: null, sending: 0 });
            emitPeers();
            sendRtc?.(frame(MESSAGE_STATE_VECTOR, YLib.encodeStateVector(doc)), peerId);
            wantedFiles.forEach((_, fileId) => askForFile(fileId, peerId));
          }),
        );
        roomCleanups.push(
          room.onPeerLeave(({ peerId }) => {
            log("peer left", peerId);
            rtcPeers.delete(peerId);
            links.delete(peerId);
            incoming.forEach((_, key) => {
              if (key.startsWith(`${peerId}:`)) incoming.delete(key);
            });
            reportProgress();
            onPresenceGone?.(`rtc:${peerId}`);
            emitPeers();
          }),
        );
        roomCleanups.push(
          channel.onMessage((data, { peerId }) => {
            heardFrom(peerId);
            const bytes = toBytes(data);
            if (!bytes || bytes.length === 0) {
              log("sync message in unexpected format:", Object.prototype.toString.call(data));
              return;
            }
            handleFrame(bytes, peerId);
          }),
        );
        // If a large transfer stops arriving (a dropped packet run, a phone
        // sleeping), ask that peer again for everything we are missing.
        const stallCheck = window.setInterval(() => {
          const now = Date.now();
          incoming.forEach((transfer, key) => {
            if (now - transfer.lastAt < STALLED_TRANSFER_MS) return;
            incoming.delete(key);
            const peerId = key.slice(0, key.lastIndexOf(":"));
            log("transfer stalled; asking again", peerId);
            if (rtcPeers.has(peerId)) {
              sendRtc?.(frame(MESSAGE_STATE_VECTOR, YLib.encodeStateVector(doc)), peerId);
            }
          });
          reportProgress();
        }, 5000);
        roomCleanups.push(() => {
          window.clearInterval(stallCheck);
          incoming.clear();
          onTransferProgress?.(null);
        });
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
      // Back in view or back online: check every link still answers.
      let hiddenAt = 0;
      const handleVisibility = () => {
        if (document.visibilityState !== "visible") {
          hiddenAt = Date.now();
          return;
        }
        if (Date.now() - hiddenAt > 5000) probe();
        rejoinIfAlone(3000);
      };
      const handleOnline = () => {
        probe();
        rejoinIfAlone(0);
      };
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
    requestFile: (fileId) => {
      if (destroyed) return;
      if (!wantedFiles.has(fileId)) {
        wantedFiles.set(fileId, { parts: null, received: 0, lastAt: 0 });
      }
      askForFile(fileId);
    },
    resync: () => {
      if (destroyed) return;
      log("resync requested");
      const vector = YLib.encodeStateVector(doc);
      rtcPeers.forEach((peerId) => sendRtc?.(frame(MESSAGE_STATE_VECTOR, vector), peerId));
      broadcastPeers.forEach((peerId) =>
        sendBroadcast?.({ from: selfId, to: peerId, kind: "sv", data: vector }),
      );
    },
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
