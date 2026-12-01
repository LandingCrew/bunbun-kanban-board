import React, { useState, useContext, useEffect, useRef } from "react";
import { CardClass, ContainerClass, uuid } from "./Classes/Classes";
import { DIRECTIONS } from "./Classes/Directions";
import { COLORS } from "./Classes/Colors";
import { downloadText, parseContainers, DEFAULT_NAMESPACE } from "./boardData";

// Identifies this tab, so the server's change events for our own saves can be ignored.
const CLIENT_ID = uuid();
const SAVE_DELAY_MS = 300;
// Browsers refuse keepalive requests with bodies over 64 KB.
const KEEPALIVE_MAX_BYTES = 60 * 1024;

// Where the board lived before it was saved to a file on the server. Never deleted.
const LEGACY_KEY = "userData";
const LEGACY_HANDLED_KEY = "bunbun.legacyImportHandled";
// A local copy of edits the server hasn't confirmed yet, so closing the tab
// (or the server being down) doesn't lose them. One per namespace.
const unsavedKeyFor = (namespace) =>
  namespace === DEFAULT_NAMESPACE ? "bunbun.unsaved" : `bunbun.unsaved.${namespace}`;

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
};

// A board nobody has touched yet: the server's default columns, with no cards.
const isFreshBoard = (board) =>
  board.version <= 1 && board.containers.every((c) => c.cards.length === 0);

const GlobalContext = React.createContext({});
export const useGlobalContext = () => useContext(GlobalContext);

// Render with key={namespace}, so switching boards starts a fresh provider.
export const GlobalContextProvider = ({ children, namespace = DEFAULT_NAMESPACE }) => {
  const API = `/api/ns/${encodeURIComponent(namespace)}`;
  const UNSAVED_KEY = unsavedKeyFor(namespace);

  // The board lives on the server, in the namespace's board file; null until loaded.
  const [containers, setContainers] = useState(null);
  const [missing, setMissing] = useState(false); // no such namespace
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState(null);
  // A question for the user: { message, actions: [{ label, run, keepOpen? }] }.
  const [prompt, setPrompt] = useState(null);

  const containersRef = useRef(null);
  containersRef.current = containers;
  const versionRef = useRef(null); // server version our state is based on
  const syncedJsonRef = useRef(null); // the server's containers at that version, as JSON
  const saveTimerRef = useRef(null);
  const savingRef = useRef(false);
  const loadedRef = useRef(false); // the first load has finished
  const missedChangeRef = useRef(false); // a remote change arrived while we couldn't take it

  const hasLocalChanges = () =>
    containersRef.current !== null &&
    JSON.stringify(containersRef.current) !== syncedJsonRef.current;

  function adopt(board) {
    versionRef.current = board.version;
    syncedJsonRef.current = JSON.stringify(board.containers);
    // Keep the ref current too, so checks before the next render see the new board.
    containersRef.current = board.containers;
    setContainers(board.containers);
  }

  async function fetchBoard() {
    const res = await fetch(`${API}/board`, { cache: "no-store" });
    if (res.status === 404) {
      setMissing(true);
      return;
    }
    if (!res.ok) throw new Error(`GET ${API}/board: ${res.status}`);
    const board = await res.json();
    setOnline(true);
    // The user edited, or a save started, while this request was in flight. Don't
    // overwrite that; the save resolves it (refetching after, or via a 409).
    if (savingRef.current || (loadedRef.current && hasLocalChanges())) {
      missedChangeRef.current = true;
      return;
    }
    adopt(board);
    if (!loadedRef.current) {
      loadedRef.current = true;
      // Only the default board can be the one the original app kept in this browser.
      if (!recoverUnsavedEdits(board) && namespace === DEFAULT_NAMESPACE) offerLegacyImport(board);
    } else {
      storage.remove(UNSAVED_KEY);
    }
  }

  const refetch = () => fetchBoard().catch(() => setOnline(false));

  // Edits kept locally whose save never reached the server (tab closed, server down).
  function recoverUnsavedEdits(board) {
    const raw = storage.get(UNSAVED_KEY);
    if (!raw) return false;
    let saved;
    try {
      saved = JSON.parse(raw);
      saved.containers = parseContainers(saved.containers);
    } catch {
      storage.remove(UNSAVED_KEY);
      return false;
    }
    if (JSON.stringify(saved.containers) === JSON.stringify(board.containers)) {
      storage.remove(UNSAVED_KEY);
      return false;
    }
    if (saved.baseVersion === board.version) {
      // Nothing changed on the server since, so just finish saving them.
      setContainers(saved.containers);
      return true;
    }
    setPrompt({
      message:
        "This browser has edits that never reached the server, and the board has changed since then. Restore your edits over the current board, or discard them?",
      actions: [
        { label: "Restore my edits", run: () => setContainers(saved.containers) },
        { label: "Discard", run: () => storage.remove(UNSAVED_KEY) },
      ],
    });
    return true;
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

  function scheduleSave(delay = SAVE_DELAY_MS) {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(save, delay);
  }

  async function save({ keepalive = false } = {}) {
    if (savingRef.current) return scheduleSave(100);
    if (!hasLocalChanges()) return;
    clearTimeout(saveTimerRef.current);
    const snapshot = containersRef.current;
    const json = JSON.stringify(snapshot);
    const body = JSON.stringify({ baseVersion: versionRef.current, containers: snapshot });
    savingRef.current = true;
    try {
      const res = await fetch(`${API}/board`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Client-Id": CLIENT_ID },
        body,
        // Lets the request finish after the tab closes (small bodies only).
        keepalive: keepalive && body.length <= KEEPALIVE_MAX_BYTES,
      });
      if (res.status === 409) {
        // Someone else (another tab, the MCP server) saved first. Take theirs.
        missedChangeRef.current = false;
        adopt(await res.json());
        storage.remove(UNSAVED_KEY);
        setNotice("The board changed elsewhere at the same moment, so your last edit was replaced by the latest version.");
      } else if (!res.ok) {
        throw new Error(`PUT ${API}/board: ${res.status}`);
      } else {
        versionRef.current = (await res.json()).version;
        syncedJsonRef.current = json;
        if (!hasLocalChanges()) storage.remove(UNSAVED_KEY);
      }
      setOnline(true);
    } catch (err) {
      console.error(err);
      setOnline(false);
      scheduleSave(2000);
    } finally {
      savingRef.current = false;
    }
    // A remote change was skipped during the save. With no newer local edits, catch
    // up now; otherwise the pending save gets a 409 and picks it up that way.
    if (missedChangeRef.current && !hasLocalChanges()) {
      missedChangeRef.current = false;
      refetch();
    }
  }

  // Initial load, then live updates pushed by the server.
  // The functions used here only read refs and call state setters, so the copies
  // from the first render stay correct; this effect must run once per mount.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetching data on mount
    refetch();
    const events = new EventSource(`${API}/events`);
    events.onmessage = (e) => {
      const { version, origin } = JSON.parse(e.data);
      if (origin === CLIENT_ID || version === versionRef.current) return;
      // Mid-save or with unsaved edits, the save resolves it; remember to catch up after.
      if (savingRef.current || hasLocalChanges()) {
        missedChangeRef.current = true;
        return;
      }
      refetch();
    };
    events.onopen = () => setOnline(true);
    events.onerror = () => {
      // An unknown namespace answers 404; stop retrying.
      if (events.readyState === EventSource.CLOSED) return;
      setOnline(false);
    };

    // Send pending edits right away when the tab is hidden or closed.
    const flush = () => {
      if (document.visibilityState === "hidden") save({ keepalive: true });
    };
    document.addEventListener("visibilitychange", flush);
    window.addEventListener("pagehide", flush);
    return () => {
      events.close();
      // Switching boards: send this one's pending edits now.
      save({ keepalive: true });
      document.removeEventListener("visibilitychange", flush);
      window.removeEventListener("pagehide", flush);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, []);

  // Keep a local copy of unsaved edits, and save them, debounced.
  useEffect(() => {
    if (containers !== null && hasLocalChanges()) {
      storage.set(
        UNSAVED_KEY,
        JSON.stringify({ baseVersion: versionRef.current, containers })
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
        <div className="h-screen flex flex-col gap-3 items-center justify-center text-white">
          <p>There&apos;s no board called &quot;{namespace}&quot;.</p>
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
