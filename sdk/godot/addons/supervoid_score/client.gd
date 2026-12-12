extends Node
class_name SupervoidScoreClient
## Asynchronous client for the SUPERVOID.CODE score API.

const IDENTITY_PREFIX := "user://supervoid-score-"
const RESPONSE_LIMIT := 512 * 1024
const RETRY_DELAY := 0.25

## Worker origin, for example https://scores.example.com.
@export var api_base_url := ""
## Identifier assigned to the game in the server's catalogue.
@export var game_id := ""
@export_range(1.0, 30.0) var timeout_seconds := 8.0
## Debug only. Plain HTTP is limited to localhost and numeric loopback addresses.
@export var allow_loopback_http := false
## Disable when the game supplies the credential from a platform keystore.
@export var persist_identity := true

var _identity_origin := ""
var _player_token := ""
var _changing_identity := false


func register_player(display_name: String) -> Dictionary:
	var origin := _api_origin()
	if origin.is_empty():
		return _failure("invalid_api_url", "Configure a valid score API origin.")
	if _changing_identity:
		return _failure("identity_busy", "Another account change is in progress.")
	_changing_identity = true
	var result := await _request(origin, "/v1/players", HTTPClient.METHOD_POST,
		{"display_name": display_name})
	_changing_identity = false
	if not result["ok"]:
		return result
	var data: Dictionary = result["data"]
	var token: Variant = data.get("player_token")
	if not _valid_token(token) or not data.get("player") is Dictionary:
		return _failure("invalid_response", "The server returned an invalid player record.", result["status"])
	var saved := _set_identity(origin, token)
	# Recovery credentials are available only through the explicit export method.
	result["data"] = {"player": data["player"], "identity_saved": saved}
	return result


func get_player() -> Dictionary:
	var origin := _api_origin()
	return await _request(origin, "/v1/me", HTTPClient.METHOD_GET, {},
		_token_for(origin), true, true)


func import_player_token(recovery_token: String) -> Dictionary:
	var origin := _api_origin()
	if origin.is_empty():
		return _failure("invalid_api_url", "Configure a valid score API origin.")
	var token := recovery_token.strip_edges()
	if not _valid_token(token):
		return _failure("invalid_player_token", "The recovery credential is invalid.")
	if _changing_identity:
		return _failure("identity_busy", "Another account change is in progress.")
	_changing_identity = true
	var result := await _request(origin, "/v1/me", HTTPClient.METHOD_GET, {}, token, true, true)
	_changing_identity = false
	if result["ok"]:
		if not result["data"].get("player") is Dictionary:
			return _failure("invalid_response", "The server returned an invalid player record.", result["status"])
		result["data"]["identity_saved"] = _set_identity(origin, token)
	return result


## This is an account credential. Present it only in a deliberate recovery flow.
func export_player_token() -> String:
	return _token_for(_api_origin())


## Signs out on this installation. The player and their published scores remain online.
func clear_identity() -> Error:
	if _changing_identity:
		return ERR_BUSY
	var origin := _api_origin()
	if origin.is_empty():
		return ERR_INVALID_PARAMETER
	var path := _identity_path(origin)
	for file in [path + ".tmp", path]:
		if FileAccess.file_exists(file):
			var error := DirAccess.remove_absolute(file)
			if error != OK:
				return error
	_identity_origin = origin
	_player_token = ""
	return OK


func list_games() -> Dictionary:
	return await _request(_api_origin(), "/v1/games", HTTPClient.METHOD_GET, {}, "", false, true)


func leaderboard(board: String = "overall", limit: int = 20, offset: int = 0,
		game_override: String = "") -> Dictionary:
	var game := game_id if game_override.is_empty() else game_override
	if not _valid_slug(game) or not _valid_slug(board) or limit < 1 or limit > 100 or offset < 0:
		return _failure("invalid_leaderboard", "Provide a game, board, and valid page.")
	var path := "/v1/games/%s/leaderboards/%s?limit=%d&offset=%d" % [game, board, limit, offset]
	return await _request(_api_origin(), path, HTTPClient.METHOD_GET, {}, "", false, true)


func start_run(board: String = "overall", client_version: String = "",
		game_override: String = "") -> Dictionary:
	var game := game_id if game_override.is_empty() else game_override
	var version := client_version
	if version.is_empty():
		version = str(ProjectSettings.get_setting("application/config/version", ""))
	if not _valid_slug(game) or not _valid_slug(board) or version.is_empty():
		return _failure("invalid_run", "Provide a game, board, and client version.")
	var origin := _api_origin()
	return await _request(origin, "/v1/runs", HTTPClient.METHOD_POST,
		{"game": game, "board": board, "client_version": version}, _token_for(origin), true)


func finish_run(run_id: String, score: int, duration_ms: int, evidence: Dictionary = {}) -> Dictionary:
	if not _valid_slug(run_id) or score < 0 or duration_ms <= 0:
		return _failure("invalid_run", "Provide a run ID, a nonnegative score, and the elapsed milliseconds.")
	var payload := {"score": score, "duration_ms": duration_ms}
	if not evidence.is_empty():
		payload["evidence"] = evidence
	var origin := _api_origin()
	return await _request(origin, "/v1/runs/%s/finish" % run_id, HTTPClient.METHOD_POST,
		payload, _token_for(origin), true, true)


func _request(origin: String, path: String, method: HTTPClient.Method, payload: Dictionary,
		token: String = "", requires_identity: bool = false, retry_once: bool = false) -> Dictionary:
	if origin.is_empty():
		return _failure("invalid_api_url", "Configure a valid score API origin.")
	if not is_inside_tree():
		return _failure("not_in_tree", "Add the score client to the scene tree before calling the API.")
	if requires_identity and token.is_empty():
		return _failure("identity_required", "Create or recover a player first.")
	var headers := PackedStringArray(["Accept: application/json"])
	var body := ""
	if method == HTTPClient.METHOD_POST:
		headers.append("Content-Type: application/json")
		body = JSON.stringify(payload)
	if not token.is_empty():
		headers.append("Authorization: Bearer " + token)
	var result := await _send(origin + path, method, headers, body)
	if retry_once and result.get("retryable", false):
		await get_tree().create_timer(RETRY_DELAY).timeout
		result = await _send(origin + path, method, headers, body)
	return result


func _send(url: String, method: HTTPClient.Method, headers: PackedStringArray, body: String) -> Dictionary:
	var request := HTTPRequest.new()
	request.process_mode = Node.PROCESS_MODE_ALWAYS
	request.timeout = timeout_seconds
	# Redirects could forward the bearer to a host the game did not configure.
	request.max_redirects = 0
	request.body_size_limit = RESPONSE_LIMIT
	add_child(request)
	var start_error := request.request(url, headers, method, body)
	if start_error != OK:
		request.queue_free()
		return _failure("request_failed", "The score request could not be started.")
	var reply: Array = await request.request_completed
	request.queue_free()
	var transport_result: int = reply[0]
	var status: int = reply[1]
	if transport_result != HTTPRequest.RESULT_SUCCESS:
		var retryable := transport_result in [
			HTTPRequest.RESULT_CANT_CONNECT, HTTPRequest.RESULT_CONNECTION_ERROR,
			HTTPRequest.RESULT_NO_RESPONSE, HTTPRequest.RESULT_TIMEOUT,
		]
		return _failure("connection_failed", "The score server could not be reached.", status, retryable)
	var response_body: PackedByteArray = reply[3]
	var parser := JSON.new()
	var valid_json := parser.parse(response_body.get_string_from_utf8()) == OK and parser.data is Dictionary
	if status < 200 or status >= 300:
		var retryable := status in [502, 503, 504]
		if valid_json and parser.data.get("error") is Dictionary:
			var details: Dictionary = parser.data["error"]
			return _failure(str(details.get("code", "api_error")),
				str(details.get("message", "The score API rejected the request.")), status, retryable)
		return _failure("api_error", "The score API rejected the request.", status, retryable)
	if not valid_json:
		return _failure("invalid_response", "The score server returned invalid JSON.", status)
	return {"ok": true, "status": status, "data": parser.data}


func _failure(code: String, message: String, status: int = 0, retryable: bool = false) -> Dictionary:
	return {"ok": false, "status": status, "error": {"code": code, "message": message}, "retryable": retryable}


func _api_origin() -> String:
	var pattern := RegEx.create_from_string("^(https?)://([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\\[::1\\])(?::([0-9]{1,5}))?/?\\z")
	var parsed := pattern.search(api_base_url.strip_edges().to_lower())
	if parsed == null:
		return ""
	var scheme := parsed.get_string(1)
	var host := parsed.get_string(2)
	var port := parsed.get_string(3)
	if scheme == "http" and not (OS.is_debug_build() and allow_loopback_http
			and host in ["localhost", "127.0.0.1", "[::1]"]):
		return ""
	if not port.is_empty():
		var number := port.to_int()
		if number < 1 or number > 65535:
			return ""
		port = "" if number == (443 if scheme == "https" else 80) else ":" + str(number)
	return scheme + "://" + host + port


func _valid_token(token: Variant) -> bool:
	return token is String and RegEx.create_from_string("^[A-Za-z0-9._~+/-]{32,160}={0,2}\\z").search(token) != null


func _valid_slug(value: String) -> bool:
	return RegEx.create_from_string("^[a-z0-9][a-z0-9-]{0,62}\\z").search(value) != null


func _identity_path(origin: String) -> String:
	return IDENTITY_PREFIX + origin.sha256_text().left(24) + ".cfg"


func _token_for(origin: String) -> String:
	if origin.is_empty():
		return ""
	if origin != _identity_origin:
		_identity_origin = origin
		_player_token = ""
		if persist_identity:
			var config := ConfigFile.new()
			if config.load(_identity_path(origin)) == OK and config.get_value("player", "origin", "") == origin:
				var token: Variant = config.get_value("player", "token", "")
				if _valid_token(token):
					_player_token = token
	return _player_token


func _set_identity(origin: String, token: String) -> bool:
	_identity_origin = origin
	_player_token = token
	if not persist_identity:
		return false
	var config := ConfigFile.new()
	config.set_value("player", "origin", origin)
	config.set_value("player", "token", token)
	var path := _identity_path(origin)
	var temporary := path + ".tmp"
	var error := config.save(temporary)
	if error == OK:
		error = DirAccess.rename_absolute(temporary, path)
	if error != OK and FileAccess.file_exists(temporary):
		DirAccess.remove_absolute(temporary)
	return error == OK
