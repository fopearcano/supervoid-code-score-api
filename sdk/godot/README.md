# SUPERVOID.CODE Scores for Godot 4

The addon handles persistent player identification, ranked run tickets, score submission, and leaderboard reads. It uses Godot's `HTTPRequest` and needs no third-party Godot plugins.

## Install

1. Copy `addons/supervoid_score` into the game's `addons` folder.
2. Add `res://addons/supervoid_score/client.gd` as an autoload named `SupervoidScores`. Using a scene with the script attached to its root node also lets you set the exported options in the editor.
3. Configure the Worker origin and the game's registered ID before making requests. Set `application/config/version` or pass the shipped client version explicitly.

```gdscript
func _ready() -> void:
    SupervoidScores.api_base_url = "https://scores.example.com"
    SupervoidScores.game_id = "almost-c"
```

Enable the `INTERNET` permission in Android export presets. For Godot Web exports, allow the game's hosting origin in the Worker CORS configuration. [Godot HTTPRequest documentation](https://docs.godotengine.org/en/stable/classes/class_httprequest.html)

## Identify the player

Call `get_player()` when loading the online scores screen. If the device has no player, let the user register a display name or recover an existing player.

```gdscript
var result: Dictionary = await SupervoidScores.register_player(player_name)
if result.ok:
    show_player(result.data.player)
```

Successful registration and recovery cache the credential for the current origin and, by default, persist it in the game's private `user://` directory. Credentials can be carried to another SUPERVOID.CODE game by explicitly revealing `export_player_token()` in your recovery UI and accepting it through `await import_player_token(token)` on the same API. Keep this value out of logs, analytics, screenshots and shared saves. It grants access to the player account. The default `user://` credential file uses plain text. Set `persist_identity = false` to manage storage in the game's platform keystore. `clear_identity()` signs the player out locally while keeping their online scores.

If a successful registration or recovery returns `identity_saved = false`, the current process still has the identity. Offer a recovery export before quitting if you expected persistence.

## Record a score

Start the ticket before starting the scored run. Use the returned seed if the game uses seeded ranked challenges. Record elapsed time with `Time.get_ticks_msec()`.

```gdscript
var ticket: Dictionary = await SupervoidScores.start_run("level-4", "1.2.3")
if not ticket.ok:
    show_online_error(ticket.error.message)
    return

var ranked_run_id: String = ticket.data.run_id
var started_at := Time.get_ticks_msec()
# Start the game here. At completion, use the same ticket and final score.
var result: Dictionary = await SupervoidScores.finish_run(
    ranked_run_id, final_score, Time.get_ticks_msec() - started_at
)
if result.ok and result.data.accepted:
    refresh_online_scores()
```

Choose `overall` for the whole-game board or the appropriate `level-N` board for an individual level. Games with other board IDs can use the same methods. If a submission loses its connection, keep the same run ID, score, elapsed duration and evidence for any retry. The SDK retries transient read and finish failures once. Registration and ticket creation require a fresh call from the game after a reported error.

Read a public board with `await SupervoidScores.leaderboard("level-4", 20, 0)`. Entries are in `result.data.entries`. Use `list_games()` to discover registered games, and pass `game_override` to look up another game's boards.

Requests return `{ok, status, data}` on success or `{ok, status, error, retryable}` on failure. Error objects expose `code` and `message`. Status zero means no HTTP response was received. Keep game input and local saves independent of these network calls.

## Run the SDK smoke test

From the repository root, run `node sdk/godot/tests/run.mjs` with Godot 4 available on your PATH, or pass the executable path as an argument. The fixture starts a local HTTP server and checks registration, recovery, origin isolation, redirects, ranking, and an identical score retry. Debug exports can use HTTP for loopback fixtures by setting `allow_loopback_http = true`. Production traffic uses HTTPS.
