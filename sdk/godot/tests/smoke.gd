extends SceneTree

const ScoreClient := preload("res://addons/supervoid_score/client.gd")
const REDIRECT_TOKEN := "redirect_test_token_00000000000000000000"
var _failures := 0


func _initialize() -> void:
	call_deferred("_exercise_sdk")


func _check(condition: bool, message: String) -> void:
	if not condition:
		_failures += 1
		push_error(message)


func _exercise_sdk() -> void:
	var endpoint := OS.get_environment("SUPERVOID_SCORE_TEST_URL")
	var client := ScoreClient.new()
	client.api_base_url = endpoint
	client.game_id = "almost-c"
	root.add_child(client)

	var blocked := await client.list_games()
	_check(blocked.get("error", {}).get("code") == "invalid_api_url", "Plain HTTP must be disabled by default")
	client.allow_loopback_http = true
	var games := await client.list_games()
	var catalogue: Array = games.get("data", {}).get("games", [])
	_check(catalogue.size() == 1 and catalogue[0].get("slug") == "almost-c", "The public game list should load")
	var unauthenticated := await client.get_player()
	_check(unauthenticated.get("error", {}).get("code") == "identity_required", "Account requests require a player")

	var created := await client.register_player("Pilot Six")
	_check(created.get("data", {}).get("player", {}).get("display_name") == "Pilot Six", "Player signup should work")
	_check(created.get("data", {}).get("identity_saved") == true, "Player identity should persist")
	_check(not created.get("data", {}).has("player_token"), "Signup results must not expose the recovery secret")
	var token := client.export_player_token()
	_check(not token.is_empty(), "An explicit recovery export should return credentials")

	var reloaded := ScoreClient.new()
	reloaded.api_base_url = endpoint + "/"
	reloaded.game_id = "almost-c"
	reloaded.allow_loopback_http = true
	root.add_child(reloaded)
	_check(reloaded.export_player_token() == token, "A fresh client should restore credentials for the same origin")
	reloaded.api_base_url = endpoint.replace("127.0.0.1", "localhost")
	_check(reloaded.export_player_token().is_empty(), "Credentials must not cross origins")
	reloaded.api_base_url = endpoint
	var account := await reloaded.get_player()
	_check(account.get("data", {}).get("player", {}).get("id") == "p-6", "Bearer identity should load the right player")

	var recovered := await reloaded.import_player_token(token)
	_check(recovered.get("data", {}).get("identity_saved") == true, "Recovery should persist over a prior saved identity")
	var redirect := await reloaded.import_player_token(REDIRECT_TOKEN)
	_check(not redirect.get("ok", false), "The authenticated request must reject redirects")
	_check(reloaded.export_player_token() == token, "Failed recovery must preserve the previous account")

	var start := await reloaded.start_run("level-4", "1.2.3")
	var run_id: String = start.get("data", {}).get("run_id", "")
	_check(not run_id.is_empty() and start.get("data", {}).get("seed") == 123, "Ranked run should return a ticket and seed")
	var finish := await reloaded.finish_run(run_id, 3210, 100000, {"steps": 14})
	_check(finish.get("data", {}).get("accepted") == true, "An identical retry should complete the run")
	var scores := await reloaded.leaderboard("level-4", 10, 0)
	_check(scores.get("data", {}).get("entries", []).size() == 1, "The ranked score should be listed")

	_check(reloaded.clear_identity() == OK, "Clearing credentials should succeed")
	var signed_out := ScoreClient.new()
	signed_out.api_base_url = endpoint
	signed_out.allow_loopback_http = true
	root.add_child(signed_out)
	_check(signed_out.export_player_token().is_empty(), "Sign-out should survive process restart")
	quit(0 if _failures == 0 else 1)
