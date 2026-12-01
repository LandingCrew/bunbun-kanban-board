import React, { useState, useContext, useEffect, useRef } from "react";
import { CardClass } from "./Classes/Classes";
import { ContainerClass } from "./Classes/Classes";
import { DIRECTIONS } from "./Classes/Directions";
import { COLORS } from "./Classes/Colors";

// Identifies this tab, so the server's change events for our own saves can be ignored.
const CLIENT_ID = crypto.randomUUID();
const SAVE_DELAY_MS = 300;

export function replaceCharacter(string, index, replacement) {
  return (
    string.slice(0, index) +
    replacement +
    string.slice(index + replacement.length)
  );
}

const GlobalContext = React.createContext({});
export const useGlobalContext = () => useContext(GlobalContext);

export const GlobalContextProvider = ({ children }) => {
  // The board lives on the server (data/board.json); null until the first load.
  const [containers, setContainers] = useState(null);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState(null);

  const containersRef = useRef(null);
  containersRef.current = containers;
  const versionRef = useRef(null); // server version our state is based on
  const syncedJsonRef = useRef(null); // the server's containers at that version, as JSON
  const saveTimerRef = useRef(null);
  const savingRef = useRef(false);

  const hasLocalChanges = () =>
    containersRef.current !== null &&
    JSON.stringify(containersRef.current) !== syncedJsonRef.current;

  function adopt(board) {
    versionRef.current = board.version;
    syncedJsonRef.current = JSON.stringify(board.containers);
    setContainers(board.containers);
  }

  async function fetchBoard() {
    const res = await fetch("/api/board", { cache: "no-store" });
    if (!res.ok) throw new Error(`GET /api/board: ${res.status}`);
    adopt(await res.json());
    setOnline(true);
  }

  function scheduleSave(delay = SAVE_DELAY_MS) {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(save, delay);
  }

  async function save() {
    if (savingRef.current) return scheduleSave(100);
    if (!hasLocalChanges()) return;
    const snapshot = containersRef.current;
    const json = JSON.stringify(snapshot);
    savingRef.current = true;
    try {
      const res = await fetch("/api/board", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Client-Id": CLIENT_ID },
        body: JSON.stringify({ baseVersion: versionRef.current, containers: snapshot }),
      });
      if (res.status === 409) {
        // Someone else (another tab, the MCP server) saved first. Take theirs.
        adopt(await res.json());
        setNotice("The board changed elsewhere at the same moment, so your last edit was replaced by the latest version.");
      } else if (!res.ok) {
        throw new Error(`PUT /api/board: ${res.status}`);
      } else {
        versionRef.current = (await res.json()).version;
        syncedJsonRef.current = json;
      }
      setOnline(true);
    } catch (err) {
      console.error(err);
      setOnline(false);
      scheduleSave(2000);
    } finally {
      savingRef.current = false;
    }
  }

  // Initial load, then live updates pushed by the server.
  useEffect(() => {
    fetchBoard().catch(() => setOnline(false));
    const events = new EventSource("/api/events");
    events.onmessage = (e) => {
      const { version, origin } = JSON.parse(e.data);
      if (origin === CLIENT_ID || version === versionRef.current) return;
      // With unsaved local edits, let the pending save resolve the conflict.
      if (hasLocalChanges()) return;
      fetchBoard().catch(() => setOnline(false));
    };
    events.onopen = () => setOnline(true);
    events.onerror = () => setOnline(false);
    return () => {
      events.close();
      clearTimeout(saveTimerRef.current);
    };
  }, []);

  // Save any local change, debounced.
  useEffect(() => {
    if (containers !== null && hasLocalChanges()) scheduleSave();
  }, [containers]);

  function loadData(rawData) {
    const parsed = JSON.parse(rawData);
    setContainers(Array.isArray(parsed) ? parsed : parsed.containers);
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
      {containers === null ? (
        <div className="h-screen flex items-center justify-center text-white">
          {online ? "Loading board…" : "Can't reach the board server. Is it running?"}
        </div>
      ) : (
        children
      )}
      {containers !== null && !online && (
        <div className="fixed bottom-4 left-4 z-50 px-3 py-2 rounded-md bg-rose-900 text-white shadow-lg">
          Board server unreachable. Changes will save when it is back.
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
    </GlobalContext.Provider>
  );
};
