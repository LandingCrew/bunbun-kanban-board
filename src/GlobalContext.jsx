import React, { useState, useContext, useEffect, useRef } from "react";
import { CardClass, ContainerClass, uuid } from "./Classes/Classes";
import { DIRECTIONS } from "./Classes/Directions";
import { COLORS } from "./Classes/Colors";
import { downloadText, parseContainers, DEFAULT_NAMESPACE } from "./boardData";

const SAVE_DELAY_MS = 300;
// Browsers refuse keepalive requests with bodies over 64 KB (counted in bytes).
const KEEPALIVE_MAX_BYTES = 60 * 1024;

// Where the board lived before it was saved to a file on the server. Never deleted.
const LEGACY_KEY = "userData";
const LEGACY_HANDLED_KEY = "bunbun.legacyImportHandled";

// Each open board keeps a local copy of edits the server hasn't confirmed yet, so
// closing the tab (or the server being down) doesn't lose them. Copies are per tab,
// so one tab can't delete another's; a tab's heartbeat tells others it's still open.
// Only copies left by tabs that are gone are recovered.
const backupPrefix = (namespace) => `bunbun.unsaved.${namespace}.`;
const aliveKey = (clientId) => `bunbun.tab.${clientId}`;
const HEARTBEAT_MS = 5000;
const TAB_GONE_MS = 15000;
// Backup keys from before backups were per tab.
const oldBackupKeys = (namespace) =>
  namespace === DEFAULT_NAMESPACE ? ["bunbun.unsaved", "bunbun.unsaved.default"] : [`bunbun.unsaved.${namespace}`];

// localStorage can be missing, full, or blocked; none of that should break the board.
const storage = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // quota exceeded (inline images) or storage blocked
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // storage blocked
    }
  },
  keys() {
    try {
      return Object.keys(localStorage);
    } catch {
      return [];
    }
  },
};

const isTabAlive = (clientId) => Date.now() - Number(storage.get(aliveKey(clientId)) || 0) < TAB_GONE_MS;

// Backups left behind by tabs that are gone, newest first: [{ key, saved }].
function orphanedBackups(namespace) {
  const prefix = backupPrefix(namespace);
  const found = [];
  for (const key of storage.keys()) {
    if (key.startsWith("bunbun.tab.")) {
      // Forget heartbeats of tabs closed long ago.
      if (Date.now() - Number(storage.get(key) || 0) > 60 * 60 * 1000) storage.remove(key);
      continue;
    }
    const isOld = oldBackupKeys(namespace).includes(key);
    if (!isOld && !(key.startsWith(prefix) && !isTabAlive(key.slice(prefix.length)))) continue;
    try {
      const saved = JSON.parse(storage.get(key));
      saved.containers = parseContainers(saved.containers);
      found.push({ key, saved });
    } catch {
      storage.remove(key);
    }
  }
  return found.sort((a, b) => (b.saved.savedAt ?? 0) - (a.saved.savedAt ?? 0));
}

// The size of a request body in bytes (body.length counts UTF-16 characters).
const byteLength = (text) => new Blob([text]).size;

// A board nobody has touched yet: the server's default columns, with no cards.
const isFreshBoard = (board) =>
  board.version <= 1 && board.containers.every((c) => c.cards.length === 0);

async function errorMessage(res) {
  try {
    return (await res.json()).error || `${res.status} ${res.statusText}`;
  } catch {
    return `${res.status} ${res.statusText}`;
  }
}

const GlobalContext = React.createContext({});
export const useGlobalContext = () => useContext(GlobalContext);

// Render with key={namespace}, so switching boards starts a fresh provider.
export const GlobalContextProvider = ({ children, namespace = DEFAULT_NAMESPACE }) => {
  const API = `/api/ns/${encodeURIComponent(namespace)}`;
  // Identifies this provider, so the server's change events for its own saves can be
  // ignored. Per provider rather than per page: after switching away and back, the
  // old provider's last save must still count as someone else's change.
  const [clientId] = useState(uuid);
  const BACKUP_KEY = backupPrefix(namespace) + clientId;

  // The board lives on the server, in the namespace's board file; null until loaded.
  const [containers, setContainers] = useState(null);
  const [missing, setMissing] = useState(null); // why the board can't be shown
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState(null);
  // A question for the user: { message, actions: [{ label, run, keepOpen? }] }.
  const [prompt, setPrompt] = useState(null);

  const containersRef = useRef(null);
  containersRef.current = containers;
  const versionRef = useRef(null); // server version our state is based on
  const etagRef = useRef(null); // fingerprint of the board file our state is based on
  const syncedJsonRef = useRef(null); // the server's containers at that point, as JSON
  const saveTimerRef = useRef(null);
  const savingRef = useRef(false);
  const loadedRef = useRef(false); // the first load has finished
  const missedChangeRef = useRef(false); // a remote change arrived while we couldn't take it
  const conflictRef = useRef(null); // the server's board, while the user picks a version
  const closedRef = useRef(false); // this provider is unmounted (board switched)

  const hasLocalChanges = () =>
    containersRef.current !== null &&
    JSON.stringify(containersRef.current) !== syncedJsonRef.current;

  function adopt(board) {
    versionRef.current = board.version;
    etagRef.current = board.etag;
    syncedJsonRef.current = JSON.stringify(board.containers);
    // Keep the ref current too, so checks before the next render see the new board.
    containersRef.current = board.containers;
    setContainers(board.containers);
  }

  async function fetchBoard() {
    const res = await fetch(`${API}/board`, { cache: "no-store" });
    if (res.status === 404) {
      setMissing(await errorMessage(res));
      return;
    }
    if (!res.ok) throw new Error(`GET ${API}/board: ${res.status}`);
    const board = await res.json();
    setOnline(true);
    // The user edited, or a save started, while this request was in flight. Don't
    // overwrite that; the save resolves it (refetching after, or via a 409).
    if (savingRef.current || conflictRef.current || (loadedRef.current && hasLocalChanges())) {
      missedChangeRef.current = true;
      return;
    }
    adopt(board);
    if (!loadedRef.current) {
      loadedRef.current = true;
      // Only the default board can be the one the original app kept in this browser.
      if (!recoverUnsavedEdits(board) && namespace === DEFAULT_NAMESPACE) offerLegacyImport(board);
    } else {
      storage.remove(BACKUP_KEY);
    }
  }

  const refetch = () => fetchBoard().catch(() => setOnline(false));

  // Edits a closed tab kept locally but never got to the server (tab closed, server
  // down). One at a time, newest first; any others are offered on the next load.
  function recoverUnsavedEdits(board) {
    for (const { key, saved } of orphanedBackups(namespace)) {
      if (JSON.stringify(saved.containers) === JSON.stringify(board.containers)) {
        storage.remove(key); // they did reach the server after all
        continue;
      }
      const unchanged =
        saved.baseEtag != null ? saved.baseEtag === board.etag : saved.baseVersion === board.version;
      if (unchanged) {
        // Nothing changed on the server since, so just finish saving them.
        storage.remove(key);
        setContainers(saved.containers);
        return true;
      }
      setPrompt({
        message:
          "This browser has edits that never reached the server, and the board has changed since then. Restore your edits over the current board, or discard them?",
        actions: [
          {
            label: "Restore my edits",
            run: () => {
              storage.remove(key);
              setContainers(saved.containers);
            },
          },
          {
            label: "Download them",
            keepOpen: true,
            run: () => downloadText(`kanban-${namespace}-unsaved-edits.txt`, JSON.stringify(saved.containers)),
          },
          { label: "Discard", run: () => storage.remove(key) },
        ],
      });
      return true;
    }
    return false;
  }

  // Boards from before the server existed were kept only in localStorage.
  function offerLegacyImport(board) {
    if (storage.get(LEGACY_HANDLED_KEY)) return;
    const raw = storage.get(LEGACY_KEY);
    if (!raw) return;
    const handled = () => storage.set(LEGACY_HANDLED_KEY, "1");
    let legacy;
    try {
      legacy = parseContainers(raw);
    } catch {
      return handled();
    }
    if (JSON.stringify(legacy) === JSON.stringify(board.containers)) return handled();
    if (isFreshBoard(board)) {
      // Nothing to lose on the server side: bring the old board over.
      handled();
      setContainers(legacy);
      setNotice("Moved the board saved in this browser into the board file.");
      return;
    }
    setPrompt({
      message:
        "This browser still has a board from before bunbun saved boards to a file. Import it? It will replace the current board.",
      actions: [
        {
          label: "Import",
          run: () => {
            handled();
            setContainers(legacy);
          },
        },
        {
          label: "Download a copy",
          keepOpen: true,
          run: () => downloadText("kanbanData-browser-backup.txt", raw),
        },
        { label: "Not now", run: () => {} },
        { label: "Never", run: handled },
      ],
    });
  }

  // Our save was refused because the board changed elsewhere (another tab, Claude, a
  // git pull). Saving pauses, the local edits and their backup stay, and the user picks.
  function resolveConflict(latest) {
    if (JSON.stringify(latest.containers) === JSON.stringify(containersRef.current)) {
      adopt(latest); // the same edit was made both places
      storage.remove(BACKUP_KEY);
      return;
    }
    conflictRef.current = latest;
    setPrompt({
      message:
        "The board was changed elsewhere (another tab, Claude, or the file itself) while you had unsaved edits. Keep your version, which replaces those changes, or use the latest board, which discards your edits?",
      actions: [
        {
          label: "Keep my version",
          run: () => {
            const theirs = conflictRef.current;
            conflictRef.current = null;
            versionRef.current = theirs.version;
            etagRef.current = theirs.etag;
            syncedJsonRef.current = JSON.stringify(theirs.containers);
            scheduleSave(0);
          },
        },
        {
          label: "Use the latest board",
          run: () => {
            const theirs = conflictRef.current;
            conflictRef.current = null;
            adopt(theirs);
            storage.remove(BACKUP_KEY);
            if (missedChangeRef.current) {
              missedChangeRef.current = false;
              refetch();
            }
          },
        },
        {
          label: "Download my version",
          keepOpen: true,
          run: () => downloadText(`kanban-${namespace}-my-version.txt`, JSON.stringify(containersRef.current)),
        },
      ],
    });
  }

  function scheduleSave(delay = SAVE_DELAY_MS) {
    clearTimeout(saveTimerRef.current);
    if (closedRef.current) return;
    saveTimerRef.current = setTimeout(save, delay);
  }

  async function save({ keepalive = false } = {}) {
    if (savingRef.current) return scheduleSave(100);
    if (conflictRef.current || !hasLocalChanges()) return;
    clearTimeout(saveTimerRef.current);
    const snapshot = containersRef.current;
    const json = JSON.stringify(snapshot);
    const body = JSON.stringify({
      baseEtag: etagRef.current,
      baseVersion: versionRef.current,
      containers: snapshot,
    });
    savingRef.current = true;
    try {
      const res = await fetch(`${API}/board`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Client-Id": clientId },
        body,
        // Lets the request finish after the tab closes (small bodies only).
        keepalive: keepalive && byteLength(body) <= KEEPALIVE_MAX_BYTES,
      });
      if (res.ok) {
        const saved = await res.json();
        versionRef.current = saved.version;
        etagRef.current = saved.etag;
        syncedJsonRef.current = json;
        if (!hasLocalChanges()) storage.remove(BACKUP_KEY);
        setOnline(true);
      } else if (res.status === 409) {
        missedChangeRef.current = false;
        resolveConflict(await res.json());
        setOnline(true);
      } else if (res.status === 404) {
        // The namespace was removed, or its file is gone. Retrying won't help; the
        // edits stay in this browser's backup.
        setMissing(await errorMessage(res));
      } else if (res.status < 500) {
        // The server refused this board (e.g. too large). Retrying sends the same thing.
        setNotice(`Couldn't save: ${await errorMessage(res)} Your changes are kept in this browser.`);
        setOnline(true);
      } else {
        throw new Error(`PUT ${API}/board: ${res.status}`);
      }
    } catch (err) {
      // Network failure or server error: keep trying while this board is open.
      console.error(err);
      setOnline(false);
      scheduleSave(2000);
    } finally {
      savingRef.current = false;
    }
    // A remote change was skipped during the save. With no newer local edits, catch
    // up now; otherwise the pending save gets a 409 and picks it up that way.
    if (missedChangeRef.current && !conflictRef.current && !hasLocalChanges()) {
      missedChangeRef.current = false;
      refetch();
    }
  }

  // Initial load, then live updates pushed by the server.
  // The functions used here only read refs and call state setters, so the copies
  // from the first render stay correct; this effect must run once per mount.
  useEffect(() => {
    closedRef.current = false;
    const beat = () => storage.set(aliveKey(clientId), String(Date.now()));
    beat();
    const heartbeat = setInterval(beat, HEARTBEAT_MS);

    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetching data on mount
    refetch();
    const events = new EventSource(`${API}/events`);
    events.onmessage = (e) => {
      const { etag, origin } = JSON.parse(e.data);
      if (origin === clientId || etag === etagRef.current) return;
      // Mid-save, mid-conflict or with unsaved edits, the save resolves it; remember
      // to catch up after.
      if (savingRef.current || conflictRef.current || hasLocalChanges()) {
        missedChangeRef.current = true;
        return;
      }
      refetch();
    };
    events.onopen = () => setOnline(true);
    events.onerror = () => {
      // A missing board answers 404 and the stream closes for good; that's not offline.
      if (events.readyState === EventSource.CLOSED) return;
      setOnline(false);
    };

    // Send pending edits right away when the tab is hidden or closed.
    const flush = () => {
      if (document.visibilityState === "hidden") save({ keepalive: true });
    };
    // A closing tab stops counting as open, so a tab opened right after it can
    // recover its backup. If the page comes back (back/forward cache), it beats again.
    const onPageHide = () => {
      save({ keepalive: true });
      storage.remove(aliveKey(clientId));
    };
    const onPageShow = (e) => {
      if (e.persisted) beat();
    };
    document.addEventListener("visibilitychange", flush);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      // Switching boards: send this one's pending edits now, once, without retries.
      // If that fails, the backup is recovered when the board is opened again.
      clearTimeout(saveTimerRef.current);
      save({ keepalive: true });
      closedRef.current = true;
      clearInterval(heartbeat);
      storage.remove(aliveKey(clientId));
      events.close();
      document.removeEventListener("visibilitychange", flush);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, []);

  // Keep a local copy of unsaved edits, and save them, debounced.
  useEffect(() => {
    if (containers !== null && hasLocalChanges()) {
      storage.set(
        BACKUP_KEY,
        JSON.stringify({
          baseEtag: etagRef.current,
          baseVersion: versionRef.current,
          savedAt: Date.now(),
          containers,
        })
      );
      scheduleSave();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scheduleSave only uses refs
  }, [containers]);

  function loadData(rawData) {
    let imported;
    try {
      imported = parseContainers(rawData);
    } catch (err) {
      alert(`Couldn't import that file: ${err.message}`);
      return;
    }
    setContainers(imported);
  }

  function addContainer() {
    setContainers((container) => {
      return [...container, new ContainerClass("")];
    });
  }

  function deleteContainer(container) {
    const newContainers = containers.filter((item) => item.id !== container.id);
    setContainers(newContainers);
  }

  function editContainerTitle(containerId, newTitle) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === containerId
    );
    prevContainers[containerIndex] = {
      ...prevContainers[containerIndex],
      title: newTitle,
    };

    setContainers(prevContainers);
  }

  function addCard(containerId) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === containerId
    );

    if (containerIndex >= 0) {
      prevContainers[containerIndex] = {
        ...prevContainers[containerIndex],
        cards: [
          ...prevContainers[containerIndex].cards,
          new CardClass("", "", containerId, [], COLORS.DEFAULT),
        ],
      };
    }
    setContainers(prevContainers);
  }

  function deleteCard(card) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === card.containerId
    );

    if (containerIndex !== -1) {
      prevContainers[containerIndex] = {
        ...prevContainers[containerIndex],
        cards: [
          ...prevContainers[containerIndex].cards.filter(
            (item) => item.id !== card.id
          ),
        ],
      };
      setContainers(prevContainers);
    }
  }

  // Moves keep the card's id, so tickets can be referred to by id over time.
  function moveCard(cardId, newContainer, cardBelowId) {
    const card = getCardById(cardId);
    if (!card || cardId === cardBelowId) return;

    const next = containers.map((c) => ({
      ...c,
      cards: c.cards.filter((item) => item.id !== card.id),
    }));
    const target = next.find((c) => c.id === newContainer.id);
    if (!target) return;

    const moved = { ...card, containerId: target.id };
    const belowIndex = cardBelowId
      ? target.cards.findIndex((item) => item.id === cardBelowId)
      : -1;
    if (belowIndex >= 0) target.cards.splice(belowIndex, 0, moved);
    else target.cards.push(moved);

    setContainers(next);
  }

  function moveContainer(container, direction) {
    const index = containers.findIndex((c) => c.id === container.id);

    if (index === -1) return;
    if (index === 0 && direction === DIRECTIONS.LEFT) return;
    if (index === containers.length - 1 && direction === DIRECTIONS.RIGHT)
      return;

    const swapWithIndex = direction === DIRECTIONS.LEFT ? index - 1 : index + 1;

    const tempContainer = containers[swapWithIndex];
    let prevContainers = [...containers];

    if (direction === DIRECTIONS.LEFT) {
      prevContainers = [
        ...prevContainers.slice(0, swapWithIndex),
        container,
        tempContainer,
        ...prevContainers.slice(index + 1, containers.length),
      ];
    } else {
      prevContainers = [
        ...prevContainers.slice(0, index),
        tempContainer,
        container,
        ...prevContainers.slice(swapWithIndex + 1, containers.length),
      ];
    }

    setContainers(prevContainers);
  }

  function getCardById(id) {
    for (const container of containers) {
      for (const card of container.cards) {
        if (card.id == id) return card;
      }
    }
  }

  function editCardTitle(card, newTitle) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === card.containerId
    );
    if (containerIndex !== -1) {
      const cardIndex = prevContainers[containerIndex].cards.findIndex(
        (item) => item.id === card.id
      );
      prevContainers[containerIndex].cards[cardIndex] = {
        ...prevContainers[containerIndex].cards[cardIndex],
        title: newTitle,
      };
      setContainers(prevContainers);
    }
  }

  function editCardColor(card, newColor) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === card.containerId
    );
    if (containerIndex !== -1) {
      const cardIndex = prevContainers[containerIndex].cards.findIndex(
        (item) => item.id === card.id
      );
      prevContainers[containerIndex].cards[cardIndex] = {
        ...prevContainers[containerIndex].cards[cardIndex],
        color: newColor,
      };
      setContainers(prevContainers);
    }
  }

  function editCardMessage(card, newMessage) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === card.containerId
    );
    if (containerIndex !== -1) {
      const cardIndex = prevContainers[containerIndex].cards.findIndex(
        (item) => item.id === card.id
      );
      prevContainers[containerIndex].cards[cardIndex] = {
        ...prevContainers[containerIndex].cards[cardIndex],
        message: newMessage,
      };
      setContainers(prevContainers);
    }
  }

  function appendImage(card, img) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === card.containerId
    );

    if (containerIndex !== -1) {
      const cardIndex = prevContainers[containerIndex].cards.findIndex(
        (item) => item.id === card.id
      );
      prevContainers[containerIndex].cards[cardIndex].images = [
        ...prevContainers[containerIndex].cards[cardIndex].images,
        img,
      ];
      setContainers(prevContainers);
    }
  }

  function deleteImage(card, index) {
    const prevContainers = [...containers];
    const containerIndex = prevContainers.findIndex(
      (container) => container.id === card.containerId
    );

    if (containerIndex !== -1) {
      const cardIndex = prevContainers[containerIndex].cards.findIndex(
        (item) => item.id === card.id
      );

      if (cardIndex !== -1) {
        prevContainers[containerIndex].cards[cardIndex].images.splice(index, 1);
        setContainers(prevContainers);
      }
    }
  }

  return (
    <GlobalContext.Provider
      value={{
        namespace,
        containers,
        addCard,
        addContainer,
        deleteContainer,
        deleteCard,
        editContainerTitle,
        editCardTitle,
        editCardMessage,
        appendImage,
        deleteImage,
        moveCard,
        moveContainer,
        editCardColor,
        loadData,
      }}
    >
      {missing ? (
        <div className="h-screen flex flex-col gap-3 items-center justify-center text-white px-4 text-center">
          <p className="font-semibold">Can&apos;t open the board &quot;{namespace}&quot;.</p>
          <p className="text-gray-400 max-w-xl break-words">{missing}</p>
          <a className="text-violet-400 hover:underline" href="#/">
            Go to the default board
          </a>
        </div>
      ) : containers === null ? (
        <div className="h-screen flex items-center justify-center text-white">
          {online ? "Loading board…" : "Can't reach the board server. Is it running?"}
        </div>
      ) : (
        children
      )}
      {containers !== null && !online && (
        <div className="fixed bottom-4 left-4 z-50 px-3 py-2 rounded-md bg-rose-900 text-white shadow-lg">
          Board server unreachable. Your changes are kept in this browser and will save when it is back.
        </div>
      )}
      {notice && (
        <button
          className="fixed bottom-4 right-4 z-50 max-w-md px-3 py-2 rounded-md bg-gray-700 text-white text-left shadow-lg"
          onClick={() => setNotice(null)}
          title="Dismiss"
        >
          {notice}
        </button>
      )}
      {prompt && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 max-w-lg px-4 py-3 rounded-md bg-gray-700 text-white shadow-lg">
          <p className="mb-3">{prompt.message}</p>
          <div className="flex flex-wrap gap-2 justify-end">
            {prompt.actions.map((action) => (
              <button
                key={action.label}
                className="px-3 py-1 rounded-md bg-gray-800 hover:text-violet-400"
                onClick={() => {
                  action.run();
                  if (!action.keepOpen) setPrompt(null);
                }}
              >
                {action.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </GlobalContext.Provider>
  );
};
