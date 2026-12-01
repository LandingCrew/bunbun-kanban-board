# Bunbun Kanban Board

I needed a simple but powerful kanban board with local storage for my work. All kanbans I have found online did not support neither Markdown nor inserting images (_crucial_), so I decided to make one!

## 📖 Introduction

- The kanban board is at 👉 https://kanban.laurazudel.me/

[![kanban](https://github.com/lau-zudelova/bunbun-kanban-board/assets/42751429/ae61a311-80f0-4f40-932b-c1fe164dc300)](https://kanban.laurazudel.me/)

## ⚡ Feature Highlights

- Click on a card to open detail.
- Pencil to enter Editing mode.
- Checkmark (`Shift + Enter`) to save changes, Back Arrow (`ESC`) to discard changes, X (click away) to close the card.

![](https://github.com/lau-zudelova/bunbun-kanban-board/blob/main/readme_resources/cardDetail.gif)

- Markdown preview:

![image](https://github.com/lau-zudelova/bunbun-kanban-board/assets/42751429/59c5300a-6c08-428f-9946-df03cfead903)

- Working checkboxes with a preview on the card:

![](https://github.com/lau-zudelova/bunbun-kanban-board/blob/main/readme_resources/workingCheckboxes.gif)
  

- Paste image from clipboard or upload it from a file
- **IMPORTANT**: Since clipboard pasting is not supported in Firefox - [link](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard_API) - you can only upload the image from file.

![](https://github.com/lau-zudelova/bunbun-kanban-board/blob/main/readme_resources/images.gif)

- `Shift + Enter` quickly saves the card and adds a new one:

![](https://github.com/lau-zudelova/bunbun-kanban-board/blob/main/readme_resources/addCardsFast.gif)

- Color coded cards:

![](https://github.com/lau-zudelova/bunbun-kanban-board/blob/main/readme_resources/changeColor.gif)

- Markdown divider in the card title:

![](https://github.com/lau-zudelova/bunbun-kanban-board/blob/main/readme_resources/divider.gif)

- Import / Export


## 📃 Sources

- ![React Markdown](https://github.com/remarkjs/react-markdown) for Markdown support!

---

💻❤🍲 by **Laura** + **Patrik**

---

## Fork: file backend, live reload and MCP

This fork keeps the board in a JSON file on disk instead of the browser's local storage,
so other tools (and Claude, through MCP) can read and change it. Open browser tabs refresh
by themselves when the file changes.

### Run it

```sh
npm install
npm run dev     # Vite dev server with the board API, http://localhost:5173
# or
npm start       # build, then serve dist/ + API, http://127.0.0.1:4310
```

The board lives in `data/board.json` (git-ignored). Set `BUNBUN_DATA` to use another file;
`PORT` / `HOST` change where `npm start` listens.

The API only answers requests addressed to `localhost`, an IP address, or `HOST`, which
blocks DNS-rebinding attacks from web pages. To reach it by another name (say
`mybox.local`), list it in `BUNBUN_ALLOWED_HOSTS` (comma-separated).

Edits not yet confirmed by the server are also kept in the browser's local storage, so
closing the tab or a server outage doesn't lose them. Boards saved in the browser by the
original app (before this fork) are imported on first load if the board file is still
empty; otherwise the page offers to import them.

### Checks

```sh
npm run lint    # ESLint over the app, server, MCP server and tests
npm test        # build, then server tests and a headless browser test
```

The browser test drives an installed Chrome or Edge through `playwright-core` (no browser
download). Set `BUNBUN_BROWSER` to the executable if it isn't found. Tests use a temporary
board file, never `data/board.json`.

### How syncing works

- `GET /api/board` returns `{ version, updatedAt, containers }`.
- `PUT /api/board` with `{ baseVersion, containers }` saves the whole board. If someone saved
  in between, it answers `409` with the current board; the page adopts it and says so.
- `GET /api/events` is a server-sent event stream with `{ version, origin }` on every change.
  The server watches the file, so edits from any process (the MCP server, a text editor)
  reach open tabs within about a quarter of a second.
- Every write takes a lock file and replaces the file atomically.
- Moving a card keeps its id (upstream gave moved cards a new one).

### MCP server

`mcp/server.js` is a stdio MCP server that edits the same file. It doesn't need the web
server running. Register it with Claude Code:

```sh
claude mcp add bunbun --scope user -- node D:/bunbun-kanban-board/mcp/server.js
```

Tools: `list_board`, `search_cards`, `get_card`, `create_card`, `update_card`, `move_card`,
`delete_card`, `create_column`, `update_column`, `delete_column`. Cards are referred to by
id, an id prefix of 4+ characters (as `list_board` prints them), or exact title; columns by
title or id. Colours are `default`, `red` and `blue`.
