# yamaha-dm7-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude (or any MCP client) **control and read back the live state** of Yamaha **DM7 / DM7 Compact / DM5** mixing consoles, with safety modes designed for live shows.

It speaks the Yamaha **RCP** (Remote Control Protocol) over TCP port 49280, the same protocol the Bitfocus Companion `yamaha-rcp` module uses. Unlike the console's OSC interface (UDP, write only), RCP gives **feedback**: values can be read, and the console reports every change made on its surface, in StageMix, in DM Editor or by another controller.

> **Status: 0.2, tested against the bundled simulator only.** The protocol details come from the Companion module and Yamaha's RCP documents for other products. See [Field test](#field-test-on-a-real-console) before using it on a show.
> Not affiliated with or endorsed by Yamaha Corporation. "Yamaha", "DM7" and "DM5" are trademarks of their owners.

*[Français plus bas](#en-français)*

## What it can do

| Tool | What it does |
|---|---|
| `dm7_status` | Connection, model, firmware, console name, current scene, safety mode |
| `dm7_connect` / `dm7_disconnect` | Choose the console at runtime / free the connection |
| `dm7_set_mode` | `readonly` (default) / `safe` / `full` |
| `dm7_get_channels` | Name, colour, ON, fader (dB), and for inputs gain, HPF, pan, DCAs |
| `dm7_set_fader` | Absolute dB, `-inf` or relative `delta_db`, on lists like `"1-8,12"` |
| `dm7_set_on` | Channel ON/OFF |
| `dm7_set_label` | Name and colour |
| `dm7_set_gain` | Head-amp gain with a step limit |
| `dm7_get_sends` / `dm7_set_send` | Sends to mixes and matrices: level, on, pre/post, pan |
| `dm7_set_dca_assign` | DCA assignment |
| `dm7_mute_groups` | Read or switch the 12 mute groups |
| `dm7_scene` | Current, info, recall, next, previous, store (full mode only) |
| `dm7_changes` | **Feedback**: what changed on the console since the last call |
| `dm7_meters` | Level meter snapshot in dB (experimental) |
| `dm7_list_params` / `dm7_get_param` / `dm7_set_param` | Any of the ~180 known parameters (EQ, filters, monitor, cue, surround...) |
| `dm7_batch` | A list of raw changes, all validated before the first one is sent |
| `dm7_export_state` | All names / colours / ON / levels as JSON (backup before a show) |
| `dm7_apply_state` | Restore an export: only the values that differ are sent |
| `dm7_set_filter` | HPF / LPF on, frequency, slope |
| `dm7_get_eq` / `dm7_set_eq` | Parametric EQ: on, bank, shelving, per band frequency / gain / Q / bypass |
| `dm7_set_pan` | Pan, balance, send to stereo |
| `dm7_cue` / `dm7_monitor` | Cue switches, monitor on / dimmer / level |
| `dm7_fade` | Timed fader fade (0.2 to 60 s) |
| `dm7_find_channels` | Find channels by name |
| `dm7_watch` | Wait N seconds and report what was touched on the console |
| `dm7_scene_list` | Scene names in a number range (experimental) |
| `dm7_discover_params` | Compare the console's own parameter list with the built-in table (experimental) |
| `dm7_raw` | Raw RCP line: queries in any mode, anything else in full mode only |

Not available through this protocol's parameter table, so not in this server: dynamics (gate / compressor), input patching, +48V / phase, inserts, effects, graphic EQ.

Every write tool accepts `dry_run: true` to show the exact RCP lines without sending anything.

## Safety

A live console is not a test bench. The server is built so that a misunderstanding costs nothing:

- **Read-only by default.** Writes are refused until the mode is switched to `safe`. `DM7_MAX_MODE` caps what the mode can be switched to (set it to `readonly` for a pure monitoring station).
- **Safe mode**: faders and sends above `DM7_FADER_CEILING_DB` (default 0 dB) are refused, the head-amp gain cannot move by more than `DM7_GAIN_STEP_DB` (default 6 dB) per command, scene store is blocked, batches are limited to `DM7_BATCH_MAX` commands.
- **Everything is validated before the first command is sent** (address, index ranges, value ranges, text). A batch with one bad line sends nothing.
- **No stale writes.** If the link drops, pending and queued commands fail. Nothing is replayed later.
- **One request in flight.** The console's `ERROR` replies don't say which command failed, so commands are strictly serialised. After a timeout the link is reset rather than risking a reply being matched to the wrong command.
- **Injection-proof.** Text with quotes, control characters or line breaks is refused, and addresses are checked against a strict pattern and the parameter table.
- **Every write tool is flagged as destructive** to the MCP client, so Claude asks before calling it (depending on your client settings). Each write is logged to stderr and, optionally, to `DM7_LOG_FILE` (JSON lines).

RCP has no authentication: anyone on the console's control network can already control it. Keep that network separate from public or guest networks.

## Install

Requirements: Node.js 20 or later, network access to the console's **For Mixer Control** IP (Setup > Network, the address DM Editor and StageMix use).

```bash
git clone https://github.com/<you>/yamaha-dm7-mcp.git
cd yamaha-dm7-mcp
npm install
npm run build
npm test   # end-to-end tests against the simulator
```

### Claude Desktop

Add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`), then restart Claude:

```json
{
  "mcpServers": {
    "yamaha-dm7": {
      "command": "node",
      "args": ["/absolute/path/to/yamaha-dm7-mcp/dist/index.js"],
      "env": {
        "DM7_HOST": "192.168.0.128",
        "DM7_MODE": "readonly",
        "DM7_MAX_MODE": "safe"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add yamaha-dm7 -e DM7_HOST=192.168.0.128 -- node /absolute/path/to/yamaha-dm7-mcp/dist/index.js
```

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DM7_HOST` | – | Console IP (can also be set with `dm7_connect`) |
| `DM7_PORT` | 49280 | RCP port |
| `DM7_MODE` | `readonly` | Mode at start-up |
| `DM7_MAX_MODE` | `safe` | Highest mode `dm7_set_mode` may select |
| `DM7_FADER_CEILING_DB` | 0 | Safe mode: highest fader / send level |
| `DM7_GAIN_STEP_DB` | 6 | Safe mode: largest gain change per command |
| `DM7_BATCH_MAX` | 128 | Safe mode: largest batch |
| `DM7_TIMEOUT_MS` | 2500 | Reply timeout |
| `DM7_LOG_FILE` | – | Append every write as JSON lines |
| `DM7_DEBUG` | – | Log every line sent to stderr |
| `DM7_PARAMS_FILE` | – | Parameter table saved by `dm7_discover_params` (used instead of the built-in one) |

## Examples

> "Which input channels are muted right now?"
> "Name channels 1 to 8 LEAD, GTR L, GTR R, BASS, KICK, SN, OH L, OH R, all red."
> "Put the QLab channels 31-32 at -10 dB." → refused in readonly; "switch to safe mode" first.
> "Did anyone touch the console since the last check?" → `dm7_changes`
> "Recall scene 12."
> "Back up the console state before soundcheck."

## Simulator

`node dist/simulator.js 49280` starts a small fake console on 127.0.0.1. Type `set MIXER:Current/InCh/Fader/Level 0 0 -1500` on its standard input to simulate a move on the surface (it is sent as a NOTIFY to connected clients). It covers the commands this server uses; it is not an emulation of the console.

## Field test on a real console

Not yet verified on hardware. The quickest way is the bundled script, on a console that is not in a show:

```bash
node scripts/field-test.mjs 192.168.1.128                # read-only
node scripts/field-test.mjs 192.168.1.128 --write 120    # also writes on ONE spare input channel, then restores it
```

It writes `field-test-report.json`: attach it to an issue.

For the complete test (every tool, through the real MCP server, with visual checks and automatic restore), see **[docs/TEST-TERRAIN.md](docs/TEST-TERRAIN.md)** (French):

```bash
node scripts/full-test.mjs 192.168.1.128 --write 120 --mix 48 --dca 24
```

The manual checklist:

1. `dm7_status`: model, firmware and current scene shown.
2. `dm7_get_channels` on inputs 1-8 matches the surface.
3. Move a fader on the surface, then `dm7_changes`: the move is listed.
4. In safe mode: `dm7_set_fader`, `dm7_set_on`, `dm7_set_label` (check the name length shown), `dm7_set_send`.
5. `dm7_scene` `current`, `recall`, `next`, `info` (the scene-number quoting is the least certain part).
6. `dm7_meters` (the format is the least verified part).
7. Run Companion `yamaha-rcp`, StageMix and this server together: check the console accepts all connections.
8. Split mode: channel numbering and `bank: "b"`.

## Credits

The DM7 parameter table (`data/dm7-params.json`) and the meter table (`data/dm7-meter-table.json`) are derived from [bitfocus/companion-module-yamaha-rcp](https://github.com/bitfocus/companion-module-yamaha-rcp) (MIT). See [NOTICE.md](NOTICE.md).

## License

MIT, see [LICENSE](LICENSE).

---

## En français

Serveur MCP pour piloter **et relire** une console Yamaha DM7 / DM5 depuis Claude. Il utilise le protocole Yamaha RCP (TCP 49280), qui donne le retour d'état : lecture des valeurs et notification de chaque changement fait sur la console, StageMix, DM Editor ou un autre contrôleur.

- **Lecture seule par défaut.** Passer en `safe` avec `dm7_set_mode` pour écrire. En `safe` : plafond de niveau (0 dB par défaut), saut de gain limité à ±6 dB, pas de mémorisation de scène.
- **`dry_run: true`** sur toute commande d'écriture montre les lignes RCP sans rien envoyer.
- **Retour d'état** : `dm7_changes` liste ce qui a bougé sur la console depuis le dernier appel.
- Testé uniquement sur le simulateur fourni : faire le [test terrain](#field-test-on-a-real-console) sur une console hors spectacle avant de l'utiliser en exploitation.
- Projet indépendant, non affilié à Yamaha.
