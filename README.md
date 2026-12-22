# FDM Monster MCP

An [MCP](https://modelcontextprotocol.io) server for [FDM Monster](https://github.com/fdm-monster/fdm-monster):
ask Claude (or any MCP client) about your 3D printer farm in plain language.

> "How is the farm doing?" · "Which printer gets free first?" · "What printed last night?" ·
> "Do I have the pokeball file for the U1?" · "Queue two pokeballs on the U1 that gets free first" ·
> "Print again what came out of Maomao yesterday" · "Send the next job to the U1" · "Pause Maomao"

**Status: early.** It reads the farm and can change the queue. By default it **never starts, pauses or cancels a
print**: a queued job waits until someone sends it from FDM Monster. Acting on printers (stage 3) is off unless
`MCP_PRINTER_CONTROL=true`, and then every action is asked twice. `MCP_READ_ONLY=true` leaves only the read tools.
This repository is here to develop it in the open and to ask the FDM Monster community whether they like the idea.

## Tools (stage 1, read)

| Tool | What it answers |
|---|---|
| `get_farm_status` | Every printer now: free, printing, paused, disconnected, not responding or disabled; for a print: file, progress, time left and when it ends; jobs queued per printer |
| `get_printer_availability` | When each printer gets free: the current print, then its queue in order, waiting for the morning in the night hours (same logic as the queue timeline) |
| `get_queue` | The print queue per printer: file, slicer time, grams, material and colors |
| `get_print_history` | What printed in a period: start, end, real time against the slicer, result (completed, failed, cancelled, unknown), grams; with a summary per result and printer |
| `search_files` | Search stored files by words of the name, material, printer model, slicer or folder |
| `check_loaded_filament` | For a queued job: the filament each tool needs against what is loaded (Snapmaker U1 tool heads, or OctoPrint + Spoolman), with the tool head that would be used |

## Tools (stage 2, the queue)

| Tool | What it does |
|---|---|
| `add_to_queue` | Queue a stored file on a printer: one or more copies, at the end or at a position |
| `reprint_job` | Queue again the file of a past job (from the history), on its printer or another one |
| `move_in_queue` | Move a queued job to another place of its printer's queue |
| `remove_from_queue` | Take a queued job out of the queue (the stored file is kept; printing jobs are never touched) |

Safety: a 3MF project without G-code is refused, and so is a file sliced for another machine when the printer has
a machine model set (*Machine model* in the printer dialog of the fork): Claude has to ask you and call again with
`ignore_model_mismatch`. "COREONE", "Prusa CORE One" and "Core One" count as the same model; "COREONEMMU3" is
another one. `remove_from_queue` is marked destructive, so clients ask before using it.

The printer list of the FDM Monster API includes each printer's API key, user and password: this server copies only
safe fields and never returns them.

## Tools (stage 3, the printers; only with `MCP_PRINTER_CONTROL=true`)

| Tool | What it does |
|---|---|
| `send_to_printer` | Send the next queued job of a free printer (or a given job of its queue): the print **starts** |
| `pause_print` | Pause what a printer prints |
| `resume_print` | Resume a paused print |
| `cancel_print` | Cancel the print of a printer; with `job_id`, only if that is the job it prints |
| `set_printer_enabled` | Enable or disable a printer, with a reason when disabling |

Every one is asked twice. The first call changes nothing: it answers what would happen (file, time, the checks) and a
`confirmToken`. Only a second call with `confirm=<token>` does it, and only if nothing changed in between (the same
printer state, the same job first in the queue, the same tool heads). A token works once and lasts 10 minutes. The
instructions of the server tell Claude to ask you between both calls, and the tools that start or cancel a print are
marked destructive, so clients ask too.

`send_to_printer` refuses when the printer is not free (printing, paused, disabled, not responding), the file was
sliced for another machine model (unless `ignore_model_mismatch` after you agree) or the loaded filament looks wrong
or too little (unless you agree to `ignore_filament_warnings`). On a Snapmaker U1 it picks the tool heads like the
web page does (or the `tool_heads` you give) and starts with bed leveling and flow calibration, without timelapse; if
the loaded filament cannot be read it sends nothing, so a U1 never starts with the default heads.
`set_printer_enabled` does not disable a printer that has a print.

## Compatibility: official FDM Monster and the fork

It is developed and tested against [chepecarlos/fdm-monster](https://github.com/chepecarlos/fdm-monster), a fork
whose improvements are being proposed to the official FDM Monster. **It also works with the official version, with
less detail**: what comes from an improvement not merged yet is simply left out of the answers. When the official
version merges one, that part works there too, without changing this server.

| Detail | Needs | Without it |
|---|---|---|
| Material and colors of queued jobs | [fdm-monster#5656](https://github.com/fdm-monster/fdm-monster/pull/5656) | Only the file, slicer time and grams |
| History jobs matched to a stored file by name | [fdm-monster#5656](https://github.com/fdm-monster/fdm-monster/pull/5656) | No `fileId` for jobs not started from File Storage |
| Machine model of each printer: `model` in the answers, the `printer_model` filter of `get_printer_availability`, the model check when queueing | The fork's *Machine model* field (not proposed yet) | No model: files are queued without the check |
| `check_loaded_filament` | The fork's filament mapping (Snapmaker U1, OctoPrint + Spoolman; not proposed yet) | Answers "not available" |
| Folders of stored files | [fdm-monster#5655](https://github.com/fdm-monster/fdm-monster/pull/5655) | No folder, the `folder` filter finds nothing |
| Filament check and tool heads in `send_to_printer` | The fork's filament mapping (as above) | Sent without the check; `tool_heads` is refused |
| Night hours (Settings) | The queue timeline of the fork (not proposed yet) | 11 p.m. to 7 a.m. |
| Klipper / Moonraker printers (Snapmaker U1) seen while printing, with the right time left | Moonraker fixes of the fork (not proposed yet) | A printing U1 may be reported as `disconnected` with no file: the official version loses the print state between Moonraker's partial updates |

With the official version, Klipper printers need *Settings > Experimental Moonraker support* enabled; printers
added before enabling it connect after a restart of FDM Monster.

Tested with: fork `2.1.1-fork.14` plus its development branch (machine model), and the official `2.1.2` (login enabled, with an API key).
Stage 3 was tested on both against an OctoPrint virtual printer; on the official `2.1.2` the history may still show a
cancelled job as printing (that is how that version records it). The tool heads of a Snapmaker U1 are tested only in
the fork.

## Run it

Next to FDM Monster in its `docker-compose.yml`:

```yaml
  fdm-monster-mcp:
    image: chepecarlos/fdm-monster-mcp:1.2.0   # amd64 and arm64 (Raspberry Pi)
    ports:
      - "127.0.0.1:3006:3002"   # local only: no authentication on this port
    environment:
      - FDM_URL=http://fdm-monster:4000
      - TZ=America/El_Salvador   # time zone of the answers
      - LOCALE=en-US             # language of the dates in the answers (e.g. es, de-DE)
      # - FDM_API_KEY=...        # only when FDM Monster has login enabled (Settings > API keys)
      # - MCP_PRINTER_CONTROL=true  # also send, pause, resume and cancel prints (asked twice)
    restart: unless-stopped
```

Images are built by GitHub Actions on every release tag ([Docker Hub](https://hub.docker.com/r/chepecarlos/fdm-monster-mcp)).
To build from the code instead: `build: https://github.com/chepecarlos/fdm-monster-mcp.git#main`.

Then add `http://localhost:3006/mcp` as an HTTP MCP server in your client, e.g. Claude Code's `.mcp.json`:

```json
{ "mcpServers": { "fdm-monster": { "type": "http", "url": "http://localhost:3006/mcp" } } }
```

`curl localhost:3006/health` answers `{"ok":true}`.

### Configuration

| Variable | Default | |
|---|---|---|
| `FDM_URL` | `http://fdm-monster:4000` | FDM Monster address |
| `FDM_API_KEY` | | API key, sent as `Authorization: Bearer`; needed when login is enabled |
| `TZ` | `UTC` | Time zone of the answers and of the `from` / `to` dates |
| `LOCALE` | `en-US` | Language of the dates in the answers (12-hour clock), e.g. `es`, `de-DE` |
| `MCP_READ_ONLY` | `false` | `true` hides the tools that change the queue or the printers |
| `MCP_PRINTER_CONTROL` | `false` | `true` adds the stage 3 tools (send, pause, resume, cancel, enable or disable), each asked twice |
| `PORT` | `3002` | Local MCP port, **without authentication**: never publish it beyond localhost |
| `MCP_PUBLIC_PORT`, `MCP_PUBLIC_URL`, `MCP_LOGIN_PASSWORD`, `OAUTH_DATA_DIR` | | Optional public port with login, see below |

### Remote access (claude.ai, phone)

claude.ai connects from the internet, so it cannot use the local port. Set these variables and the
server opens a second port that only serves `/mcp` with a token, the OAuth 2.1 endpoints and a
password page; everything else answers 404. FDM Monster itself is never exposed.

| Variable | |
|---|---|
| `MCP_PUBLIC_PORT` | e.g. `3003`. Publish it **only** through an HTTPS proxy (Tailscale Funnel, Caddy, …) |
| `MCP_PUBLIC_URL` | Public HTTPS address, e.g. `https://fdm-monster-mcp.example.ts.net` |
| `MCP_LOGIN_PASSWORD` | Password asked when connecting, 12 characters or more |
| `OAUTH_DATA_DIR` | Folder for clients, tokens (hashed) and `access.log`, default `/data`: mount a volume |

In claude.ai: Settings > Connectors > Add custom connector > `<MCP_PUBLIC_URL>/mcp`, then type the
password. Ten wrong passwords in 15 minutes lock the login for 15 minutes. Access tokens last 1 hour
and refresh tokens 90 days. To cut every client off: change the password, delete `oauth.json` from
`OAUTH_DATA_DIR` and restart.

Example with Tailscale Funnel (Funnel must be allowed for the node in the tailnet policy; the alias is needed because
inside the sidecar its own hostname would resolve to itself):

```yaml
  fdm-monster-mcp:
    # ...as above, plus:
    environment:
      - MCP_PUBLIC_PORT=3003
      - MCP_PUBLIC_URL=https://fdm-monster-mcp.<your-tailnet>.ts.net
      - MCP_LOGIN_PASSWORD=${MCP_LOGIN_PASSWORD}
    volumes:
      - ./mcp_data:/data
    networks:
      default:
        aliases: [mcp-server]

  ts-fdm-monster-mcp:
    image: tailscale/tailscale:latest
    hostname: fdm-monster-mcp
    environment:
      - TS_AUTHKEY=${TS_AUTHKEY}
      - TS_STATE_DIR=/var/lib/tailscale
    volumes:
      - ./ts_mcp_data:/var/lib/tailscale
    devices: [/dev/net/tun:/dev/net/tun]
    cap_add: [NET_ADMIN]
    entrypoint: /bin/sh -c "/usr/local/bin/containerboot & until tailscale status --peers=false 2>/dev/null | grep -q fdm-monster-mcp; do sleep 2; done; tailscale funnel --bg http://mcp-server:3003; wait"
```

## Roadmap

1. **Read-only** (done).
2. **Queue:** add a file, print again a past job, reorder, remove from the queue, check the loaded filament (done).
3. **Printers, with confirmation:** send the next queued job, pause, resume, cancel (by job id), enable or disable
   (this version, with `MCP_PRINTER_CONTROL=true`).
4. **With [Spoolman](https://github.com/Donkie/Spoolman):** is there enough filament, a plan for the day, record usage.

Never on purpose: deleting things, sending raw G-code, changing settings, uploading files.

## Español

Servidor MCP para preguntarle a Claude por la granja de impresoras de FDM Monster, en el idioma que quieras
(las herramientas están en inglés; Claude responde en el idioma del usuario). Lee la granja y puede cambiar la cola
(agregar, reimprimir, mover, quitar). Con `MCP_PRINTER_CONTROL=true` también envía, pausa, reanuda y cancela
impresiones y habilita o deshabilita impresoras, siempre en dos pasos: primero dice qué va a hacer y solo lo hace
cuando se confirma. Funciona completo con el fork `chepecarlos/fdm-monster` y con menos detalle con la versión oficial (tabla
de compatibilidad arriba).

## License

[MIT](LICENSE)
