# Model overlay (`~/.chroxy/models.json`)

Add, relabel, or re-price a model **at runtime, with no Chroxy release** — by dropping a small JSON file next to your config. The overlay is Chroxy's lightest "serve a model the build doesn't know about yet" lever: edit the file and the change is picked up live (hot-reload), no restart.

> **Scope:** by default an entry applies to the **Claude registry** (`claude-sdk` / `claude-cli` / `claude-tui` / docker-wrapped Claude). Since [#6377](https://github.com/blamechris/chroxy/issues/6377) an entry can carry a **`provider` field** to target any other provider's registry instead (Gemini, Codex, DeepSeek, Ollama, config-driven endpoints) — see [Targeting a specific provider](#targeting-a-specific-provider-non-claude). **Labels, context windows, and new-model seeding work for every provider.** Overlay **`pricing`** is honored wherever the provider reports per-token cost — Claude (always) and **DeepSeek** ([#6381](https://github.com/blamechris/chroxy/issues/6381)); Ollama is intentionally `$0`, config-driven endpoints price via their own `pricing` / discovery, and Gemini/Codex don't report token cost so pricing is moot there.

Claude's SDK discovery is a partial observation on each session initialization. Chroxy
retains previously observed Claude targets across sessions and cache reloads, replacing
metadata only for targets reported again. A release's static model table does not retire
a previously reported alias, version or date. Explicit registry/cache reset clears those
observations. Overlay-only entries and their synthesized 1M variants stay out of
the model cache and disappear when their declaration is removed. A variant the
provider explicitly reports remains a provider observation. Other providers
continue replacing their discovered rosters.

The picker keeps provider aliases, version pins, dated pins and 1M variants as separate
choices when they name different provider targets. Repeated labels receive alias or pin
descriptors; tapping still sends the original selection ID. Headers and status labels use
the same formatter. An absent dated Claude running ID may borrow its matching version's
label for display, but that never marks the undated choice as selected. An unresolved
SDK `default` target is shown as **Provider default**.

## Resetting stale model-cache entries

Older schema-v2 caches may contain a row added only by a past overlay declaration.
They do not identify whether that row came from an actual provider observation or
from the older overlay-union bug. Chroxy preserves valid cached rows rather than
assuming provenance and deleting a genuine model. New overlay-only rows and their
synthesized variants no longer enter the model cache.

If a stale declaration-only choice remains after you remove its overlay entry,
explicitly reset the affected model cache:

1. Stop the daemon, including the desktop-managed server, so it cannot rewrite the
   cache while you move it.
2. Back up the specific cache file by renaming it. For the default Claude registry:

   ```sh
   model_cache_path="$HOME/.chroxy/models-cache.json"
   mv -i "$model_cache_path" "$model_cache_path.before-reset-$(date -u +%Y%m%dT%H%M%SZ)"
   ```

   If you configured an absolute `CHROXY_CONFIG_DIR`, use that directory in the
   path instead. For a non-Claude registry, use its `models-cache.PROVIDER.json`
   file rather than the Claude cache. Do not move `models.json`, `config.json`,
   credentials, identity keys, or session state.
3. Restart the server normally. The registry starts from its static models and
   current overlay, then repopulates observations through discovery.

This explicit reset clears that registry's cached model observations and learned
context windows. Keep the backup if you need to recover them. It does not change
saved default selections or the current overlay declarations; a saved selection
must still be offered by the selected provider before a new session uses it.

## Location

```
$CHROXY_CONFIG_DIR/models.json      # if CHROXY_CONFIG_DIR is set
~/.chroxy/models.json               # otherwise (default)
```

It sits next to `config.json` and the model cache. The file is optional — absent means "no overrides".

## Format

A JSON **object keyed by the model's full id**. Every field except the key is optional:

```json
{
  "claude-opus-5-20260601": {
    "shortId": "opus-5",
    "label": "Opus 5",
    "contextWindow": 200000,
    "pricing": { "input": 15, "output": 75, "cacheRead": 1.5, "cacheWrite": 18.75 }
  },
  "claude-sonnet-4-6": {
    "label": "Sonnet 4.6 (my relabel)"
  }
}
```

| Field | Meaning |
|-------|---------|
| *(key)* | The model's **full id** — what gets passed to the SDK/CLI. Required. |
| `fullId` | Optional override for the id; defaults to the key. |
| `shortId` | Optional alias (e.g. `opus-5`) the picker and `set_model` accept. Defaults to a derived short id. |
| `label` | Optional display name in the picker. Defaults to a humanized id. |
| `contextWindow` | Optional token window (positive number) for the context meter. |
| `pricing` | Optional USD-per-MTok rates: `{ input, output, cacheRead, cacheWrite }`. Absent → cost reads `null` (not `$0`). Honored for Claude and DeepSeek — see the scope note. |
| `provider` | Optional provider name (e.g. `"gemini"`, `"codex"`, `"deepseek"`) to target that provider's registry instead of Claude's. Omit for Claude models. |

### What an entry does

- **A new full id** (not already known) is **seeded like a built-in model**: it shows up in the dashboard/mobile picker, resolves by both its full and short id, and **lands in the allowlist** so `set_model` and session creation accept it — no release.
- **An existing id** has its `label` / `contextWindow` / `shortId` overridden (overlay wins over the static heuristic) — **including after a provider refresh that stops reporting the id** ([#7777](https://github.com/blamechris/chroxy/issues/7777)). Where the provider *does* still report the model, its own values win: the overlay is how you add or keep a row, not how you relabel one the binary currently serves.
- **Declaring an id keeps it in the picker.** On a provider whose roster is its own discovery answer (codex and the config-driven endpoints), Chroxy drops shipped-but-no-longer-reported models from the picker ([#7761](https://github.com/blamechris/chroxy/issues/7761)) — *unless* your overlay names the id. That is keyed on the entry's **presence**, whatever the entry does: a cosmetic relabel, a `contextWindow` tweak, or a `pricing`-only entry all count as "this model exists, offer it", so an entry you wrote to re-price a model will also keep that model listed once the provider retires it. Delete the entry to let it drop again — including after a restart: a row that is in the picker **only because your entry names it** is held out of the model cache, so there is nothing on disk for the next boot to serve it from. **Learned context windows are cached separately from the withheld model rows.** A measured window survives restart while its direct declaration or synthesized variant's base remains declared; removing that declaration removes the learned window too. This preserves measurements without allowing an overlay-only model choice to outlive its declaration. (A model the provider *does* still report is cached like any other row, learned context window included — it keeps its place in the picker whether or not your entry names it, so deleting the entry takes nothing away. This holds even in the window where the roster came from the cache and no refresh has landed yet: a hot overlay reload cannot push your `label` / `contextWindow` onto such a row — the cached, provider-reported copy always wins for an id the cache already carries ([#7808](https://github.com/blamechris/chroxy/issues/7808)).)
- **Pricing precedence:** overlay `pricing` (matched on the resolved full id) > the built-in pricing table > `null`. A missing `pricing` block does *not* shadow the built-in table.
- **Live SDK values still win** for the context window: when the Agent SDK reports a model, its values are consulted ahead of the overlay row, so the overlay never pins a stale window over fresh SDK data.

### Targeting a specific provider (non-Claude)

Add a `provider` field to route an entry to that provider's own registry instead of Claude's ([#6377](https://github.com/blamechris/chroxy/issues/6377)):

```json
{
  "gemini-3.0-pro": {
    "provider": "gemini",
    "label": "Gemini 3.0 Pro",
    "contextWindow": 2000000
  },
  "deepseek-v4": {
    "provider": "deepseek",
    "label": "DeepSeek V4"
  }
}
```

- A tagged entry seeds/overrides **that** provider's picker + allowlist and is **isolated** — a `gemini` entry never bleeds into Codex or Claude.
- Routing is by the field's **presence**, not by validating the name; a Claude provider name (or omitting the field) lands on the Claude registry, so just omit `provider` for Claude models.
- Tagged entries hot-reload like Claude ones, and the save is **pushed, not waited for**: the reload emits a provider-tagged `available_models` broadcast for each registry it changed ([#7722](https://github.com/blamechris/chroxy/issues/7722), shipped in [#7733](https://github.com/blamechris/chroxy/pull/7733)), so a connected picker refreshes as soon as the debounced save lands rather than at the provider's next models fetch. Each message carries that provider's own roster and tag, instead of a single message built from the Claude registry and hardcoded `provider: 'claude-sdk'`. Clients keep **one roster per provider** and each session reads its own ([#7728](https://github.com/blamechris/chroxy/issues/7728), [#7758](https://github.com/blamechris/chroxy/pull/7758)) — so a Claude roster cannot hide a codex session's picker, and a codex session cannot render Claude chips that would send a Claude id to codex.
- **Who receives a tagged roster:** only clients whose **active session** runs that exact provider. A client with no active session, or one on a Claude-family provider, gets the Claude roster and not the `gemini` / `codex` one; it reads that provider's roster when it opens a session on it (a fresh connect resolves the roster the same way).
- **Claude-family tags are per recipient.** `claude-sdk`, `claude-cli`, `claude-tui` and `claude-byok` share one registry, and clients file each roster under the exact tag it arrives with. So the default-registry roster is re-sent once per Claude-family name, each copy delivered only to the sessions that resolve to that name and tagged with it, which is the same tag a reconnect would give them ([#7756](https://github.com/blamechris/chroxy/issues/7756), [#7895](https://github.com/blamechris/chroxy/issues/7895)). A `claude-tui` or `claude-cli` session therefore sees a Claude overlay edit live, the same as a `claude-sdk` one.
- **`pricing` applies wherever the provider reports per-token cost** — e.g. a `provider: "deepseek"` entry re-prices a DeepSeek model with no release ([#6381](https://github.com/blamechris/chroxy/issues/6381)), overriding the shipped static rate. Ollama is `$0` by design; Gemini/Codex don't report token cost; config-driven endpoints carry their own `pricing`.
- To *serve* (not just list) a new model on a static-allowlist provider (`gemini`, `deepseek`), you still want [`providers.allowAnyModel`](../providers.md#serving-a-new-model-without-a-release-providersallowanymodel) — the overlay makes it appear in the picker; `allowAnyModel` lets an unlisted id through validation. **Codex is no longer one of those** ([#7727](https://github.com/blamechris/chroxy/issues/7727)): **once the binary has answered `model/list`**, it validates against the ids that answer carried, so an overlay row for a model codex does not serve stays listed-but-unselectable rather than becoming servable. Before that answer arrives codex is **unrestricted** — a cold daemon, an unresolved probe, or a `codex` binary that cannot be reached — and in that window an overlay row for *any* id is servable, then stops being servable the moment a catalog lands. A host whose codex binary is permanently unreachable stays in that window permanently.
- **The codex stopgap works now, and you usually do not need it.** A `provider: "codex"` row used to be actively counterproductive: the hot-reload broadcast was Claude-tagged, so the row never reached the codex client *and* the mismatched tag hid that session's picker outright. Since [#7733](https://github.com/blamechris/chroxy/pull/7733)/[#7758](https://github.com/blamechris/chroxy/pull/7758) it does what the guide always said it did. Its reach is still narrower than the Claude case: codex's roster is the installed binary's own `model/list` answer, and an overlay row is only merged for a `fullId` that roster does not already carry — but **for those ids the overlay now wins outright**, label, window and `shortId` included ([#7777](https://github.com/blamechris/chroxy/issues/7777)). Before that fix the row was dropped with the static it decorated; a half-fix that restored only its *membership* would have handed the label and window back to Chroxy's own in-repo table, so both are pinned. So it is the lever for a picker entry on a host whose binary **cannot be asked**, and for keeping a model codex has retired — not for relabelling or re-windowing a model codex already reports, where the binary's own values win.

## Hot-reload

The overlay is watched and re-folded into the registries on change ([#5932](https://github.com/blamechris/chroxy/issues/5932)) — edit-and-save takes effect without a restart. A successful save is then **pushed to connected clients**: one `available_models` message per affected registry, each provider-tagged ([#7722](https://github.com/blamechris/chroxy/issues/7722)):

- The **default (Claude) registry** is always broadcast, whatever the save changed.
- Every **non-Claude registry whose overlay entries actually changed** (an entry added, edited, or removed — a provider whose last entry you deleted counts) gets its own message. A registry the save did not touch is not re-sent. A `provider` naming a Claude-family, unknown or unregistered provider resolves to the Claude registry and never produces a separate broadcast under that name.
- Each message reaches only the clients it is the roster for (see [Targeting a specific provider](#targeting-a-specific-provider-non-claude)). Clients keep one roster per provider ([#7728](https://github.com/blamechris/chroxy/issues/7728)), so a save that touches several providers updates each provider's picker independently; no roster overwrites another.

Safety:

- **Malformed JSON** (or a non-object root) is rejected with a warning and the **last-good overlay is kept** — a typo mid-edit never wipes your overrides, and nothing is broadcast.
- **Deleting the file** legitimately **clears** the overlay (an explicit operator action).
- If the directory can't be watched, edits fall back to needing a restart (a warning says so).

## Notes & limits

- **Secrets never belong here** (same posture as `config.json`) — the overlay only carries model metadata.
- `claude-fable-5` (Fable) is GA and selectable — it was banned as a preview in [#6219](https://github.com/blamechris/chroxy/issues/6219) and re-enabled once it shipped generally. The `DISALLOWED_MODEL_IDS` mechanism is retained (empty) so a future model can be excluded the same way.
- Untagged entries are Claude-registry-scoped; use a `provider` field for other providers (see [Targeting a specific provider](#targeting-a-specific-provider-non-claude)). `pricing` overrides apply to Claude and DeepSeek (the providers that report per-token cost).
- This complements, not replaces, the SDK's live `supportedModels()` push — a brand-new Claude model the SDK already knows about appears with no overlay at all; the overlay is for getting *ahead* of the build (or fixing a label/price) before the SDK or a release catches up.

## When to reach for which lever

| Goal | Use |
|------|-----|
| Surface/relabel/price a **Claude** model now | this overlay |
| Serve a new **Gemini/DeepSeek** model | [`providers.allowAnyModel`](../providers.md#serving-a-new-model-without-a-release-providersallowanymodel) |
| Serve a new **Codex** model | nothing — the binary's own `model/list` is the allowlist *once it has one* ([#7727](https://github.com/blamechris/chroxy/issues/7727)); until then codex accepts any id. See [where the codex list comes from](../providers.md#where-the-model-list-comes-from-modellist) |
| Get a **Codex** picker entry on a host whose binary can't be asked, or keep one it has retired | this overlay, with `"provider": "codex"` — it applies to ids the binary's own roster lacks, and for those your `label` / `contextWindow` / `shortId` win ([#7777](https://github.com/blamechris/chroxy/issues/7777)) |
| Add a model to a **config-driven endpoint** | the endpoint's `models` array or [`modelDiscovery`](../providers.md#model-discovery) |
| Use a new **Ollama** model | just `ollama pull` it — already unrestricted |
