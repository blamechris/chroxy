#!/usr/bin/env node
/**
 * lint-write-only-ctx-fields.mjs — fail per-connection state that is WRITTEN
 * but never READ, whether it lives on a handler context (#7452) or in a
 * module-level binding (#7467). The class is the one #7421 named.
 *
 * THE CLASS
 * ---------
 * `packages/app/src/store/message-handler.ts` keeps all resettable
 * per-connection state on one module-level object, `_ctx`. A field there can
 * lose its last reader — a guard is deleted, a branch is simplified, a handler
 * moves to store-core — while every `_ctx.field = ...` assignment survives. The
 * result compiles, type-checks, lints, and passes every test: writing to a
 * field nobody reads is indistinguishable from working code. TypeScript has
 * nothing to say about it either — `noUnusedLocals` does not reach interface
 * members, and the field IS "used", by its own writes.
 *
 * It has now happened twice in a row, in the same file:
 *   - #7421  `isSessionSwitchReplay` — four write sites, zero readers, found
 *            only by a hand archaeology pass across the app store.
 *   - PR #7446, first commit — the FIX for #7421 removed the last reader of
 *            `pendingSwitchSessionId` and left its setter plus three clears
 *            behind. Caught by the review panel on the PR that existed to
 *            remove exactly this shape, and fixed in 052227e36.
 *
 * Two instances, the second created while removing the first, with nothing
 * automated in between. That is what this lint is for.
 *
 * The DASHBOARD store holds the same per-connection state and is exposed to
 * the same class, without a context object to hang it on: `_store`,
 * `_evaluatorPending`, `_pendingTrustGrants`, `_pendingMcpServerOps` and ~74
 * more are module-level `let`/`const` bindings spread across
 * `packages/dashboard/src/store/` (#7467). A `Map` there that is populated and
 * cleared but never consulted compiles, type-checks and passes every test in
 * exactly the same way. `noUnusedLocals` does not reach it either: the binding
 * IS used, by its own writes.
 *
 * THE HEURISTIC
 * -------------
 * A target declares a ROSTER of names and a REFERENCE SHAPE, then every
 * reference of that shape in the target's non-test sources is classified. Two
 * kinds, sharing one classifier (see TARGETS):
 *
 *   kind 'interface'        roster = the members of a named `interface` (plus
 *                           base interfaces it `extends` in the same file);
 *                           reference = `<receiver>.<field>`.
 *   kind 'module-bindings'  roster = module-level `let`/`const` STATE declared
 *                           in each discovered file; reference = a BARE
 *                           identifier. A `const` bound to a literal, to a
 *                           plain alias or to a function is a constant, not
 *                           state, and is not in the roster.
 *
 * Either way each reference is classified:
 *
 *   WRITE  the reference is the TARGET of an assignment — `=` (not `==`, `===`
 *          or `=>`), any compound assignment (`+=`, `??=`, `>>>=`, …), a
 *          `++`/`--` in either position, or a `delete`. On a target that
 *          enables IN-PLACE MUTATION (below), also a mutator call or an index
 *          or property assignment THROUGH it at statement position —
 *          `m.set(k, v);`, `o[k] = v;`, `o.field = v;`.
 *   READ   anything else — a condition, a right-hand side, a property or method
 *          access through it (on a target without in-place mutation,
 *          `_ctx.set.clear()` and `_ctx.map[k] = v` must read `_ctx.set` /
 *          `_ctx.map` first), a template interpolation, an argument.
 *
 * A name with at least one WRITE and zero READs FAILS the lint, naming it and
 * every write site.
 *
 * `++`/`--` is a write and NOT a read — but only at STATEMENT POSITION, which
 * is the literal test the code applies (`atStatementStart`): the reference
 * begins a statement. `n++;` and `for (;; n++)` qualify, so a name whose sole
 * consumer is its own increment still has no reader. `return n++` and
 * `String(++n)` do not, and are therefore reads as well. The refinement is not
 * hypothetical: both live shapes exist in the dashboard store
 * (`nextReconnectAttempt`, `requestFileContent`), and without it the lint's
 * first run reported two false positives. It changes nothing for the app
 * target, which has no `++` on a context field at all.
 *
 * "Begins a statement" is decided three ways (#7554). The previous significant
 * character closed the previous statement — `;`, `{`, `}`, `)`, or nothing.
 * The previous WORD is `else` or `do`, the only two keywords the grammar lets
 * introduce a statement with no punctuation between them and it. Or the
 * previous character closed a complete primary expression (`]`, a string or
 * template close, a digit) and the reference starts a new LINE, which is
 * automatic semicolon insertion — the shape a semicolon-free module is made
 * of. The first was the whole rule until #7554, and it lost exactly two live
 * in-place writes to the other two: `else _pendingTranscriptFetches.set(…)`
 * (message-handler.ts:1084) and `pending.clear()` after `[…]`
 * (scheduledTaskRequests.ts:95). A sweep of every in-place-shaped reference on
 * both rosters found those two and no others.
 *
 * Statement position is a STRICT SUBSET of "the value is discarded", and the
 * difference is a gap rather than a synonym (#7530 F2). `void n++;` and
 * `c && n++;` discard the value too, yet neither is at statement position, so
 * both classify as READS. That direction only ever RESCUES a name from the
 * failure bucket, so it cannot produce a false accusation — but a binding
 * whose sole mutation is written that way is invisible to this lint. Both
 * shapes are pinned in the harness so the gap stays a documented decision
 * rather than an assumption about what the regex does.
 *
 * A `const` module-level binding cannot be reassigned, so for the
 * module-bindings kind IN-PLACE MUTATION is the only write shape it has, and
 * there are exactly two of those. A MUTATOR CALL at statement position —
 * `m.set(k, v);`, `m.clear();`, `arr.push(x);` (#7467) — and an INDEX or
 * PROPERTY MUTATION at statement position — `o[k] = v;`, `o.field = v;`,
 * `o[k] += v;` (#7537), `o[k]++;`, `o.field--;` (#7553). Without both, every
 * `const _x = new Map()` AND every `const o: Record<string, T> = {}` in the
 * roster would have zero writes by construction and could never reach the
 * failure bucket: a guard reporting clean on state it structurally cannot
 * fail. Statement position is what keeps `if (m.delete(k))`,
 * `const last = arr.pop()`, `const x = (o[k] = v)` and `return o[k]++` reads.
 *
 * The second shape landed after the first shipped without it, and the hole it
 * left was not theoretical. `gitOneshotTimers` (connection.ts) reported SIX reads and
 * ZERO writes, four of those six references being `gitOneshotTimers[key] = …`;
 * deleting both of its genuine readers on the real file left this lint green at
 * exit 0. It reports 2r/4w now, and that same mutation fails.
 *
 * AND IT ARRIVED IN TWO PIECES, which is the other half of the lesson. #7537
 * taught `isWriteAt` to step over ONE accessor before testing the ASSIGNMENT
 * operator; the INCREMENT test one line above it was left reading the unstepped
 * text, so `o[k] = v`, `o[k] += 1` and `++o[k]` were writes while `o[k]++` was
 * a read — three spellings of one mutation, two classifications, and a
 * `const counts: Record<string, number> = {}` mutated only by `counts[k]++`
 * still unfailable by construction. #7553 routes both operators through one
 * shared scan (`accessorStepEnd`) rather than a second bracket matcher, which
 * is what stops there being a third such gap: a hand-written copy of a
 * classifier is precisely the drift this lint exists to catch. Measured on the
 * live tree, it moved `_encryptionState` (`_encryptionState.sendNonce++`,
 * message-handler.ts:680) from 7r/5w to 6r/6w, and nothing else.
 *
 * ONE ACCESSOR STEP counts, which is the adjudication the mutator rule already
 * makes for `m.get(k).push(x)`: `o.a.b = v`, `o[i][j] = v` and `o.a.b++` store
 * into or mutate the object held in `o.a` / `o[i]`, so `o` itself is genuinely
 * read there. One scan enforces that for every operator.
 *
 * Both shapes ride ONE per-target flag, `inPlaceMutationIsWrite`, and since
 * #7532 it is ON FOR BOTH TARGETS. The decision, recorded rather than
 * inherited:
 *
 *   - The module-bindings kind NEEDS it. A `const` cannot be reassigned, so
 *     without it write-only is unreachable by construction for every
 *     `const _x = new Map()` and every `const o: Record<string, T> = {}`.
 *   - The interface kind never needed it — a context field IS reassignable, so
 *     `_ctx.f = v` already reaches the failure bucket. But "did not need it" is
 *     not "should not have it", and the difference had hardened into documented
 *     semantics that nothing had ever chosen. What it buys is the #7421 class
 *     for a field that HOLDS a container: `_ctx.replayingSessions.add(id)` plus
 *     `.clear()` with no `.has()` anywhere was rescued by its own reset
 *     assignment and so never JUDGED on whether anything reads the contents.
 *   - It cost nothing live. Measured at the flip: 16 fields, 16 read, 0
 *     write-only — the same SUMMARY as the flag off. Not the same underneath,
 *     and the difference is worth stating rather than rounding away: EIGHT
 *     fields shift composition, because a mutator call that used to count as a
 *     read now counts as a write. No field crosses into the failure bucket,
 *     which is what "cost nothing" means here.
 *   - It costs something future, and that is the honest half: the read-side
 *     gaps in WHAT IT CANNOT SEE now have teeth on this target too. A field
 *     whose only reader is a SPREAD (`{ ..._ctx.set }` yields zero references)
 *     would be called write-only. That was already true for the binding kind.
 *
 *     Three fields are one refactor from it, having lost the cushion of
 *     mutator-calls-counting-as-reads: `postPermissionSplits` (5r/0w -> 1r/4w),
 *     `tokenToRender` and `clientRender` (both 2r/0w -> 1r/1w). Each now rests
 *     on a SINGLE read reference — `postPermissionSplits` on the hand-off that
 *     passes the Set by reference into the shared-delta context, the other two
 *     on one `.summary()` call. Rewrite that one line as a destructure or a
 *     spread, or drop it while the mutations survive, and the field is called
 *     write-only. Naming them is the point: this is a documented cost, and a
 *     documented cost nobody can locate is just a sentence.
 *
 * Until #7532 the interface path did not merely default the flag off — it
 * never THREADED it. `classifyReferences` took no options, so setting
 * `inPlaceMutationIsWrite` on an interface TARGET changed nothing and said
 * nothing. A configuration key that is silently inert is the shape this file
 * exists to catch, so it is wired on both kinds now whatever its value.
 *
 * A field with NO reference at all is a WARNING, not a failure — and the
 * distinction is load-bearing rather than squeamish. Zero references is the
 * signature of both "dead field" and "reached some way this regex cannot see",
 * and when this lint landed the tree contained the second: `rttSmoother` was
 * held on the context so that replacing the context replaced it, while its two
 * consumers closed over the LOCAL `const rttSmoother` that
 * `createDefaultContext` built it from. `_ctx.rttSmoother` was never written
 * either, so it was not the #7421 class, and failing on it would have bought an
 * allowlist entry that suppresses a whole category rather than a case. The
 * warning names such a field on every run (as a GitHub `::warning::`
 * annotation) so it stays visible instead of silent.
 *
 * #7468 resolved that one instance the other way — both consumers now read
 * `ctx.rttSmoother` — so the bucket is EMPTY today and a clean run emits no
 * `::warning::` at all. That is the point of the bucket: a standing warning on
 * every green run trains readers to skip warnings, which is precisely the
 * signal a genuinely dead field would have to arrive on. The closure-capture
 * shape stays documented here because the lint still cannot see it, not
 * because an instance of it survives.
 *
 * WHAT IT CANNOT SEE — read this before trusting a green run
 * ----------------------------------------------------------
 * The classifier is a regex over comment-stripped source, not a type-aware
 * parse. `scripts/` sits outside every workspace package and installs no
 * dependencies — the Scripts Tests CI job does not run `npm ci` at all — so a
 * real TS parse is not available here. The gaps, stated rather than papered
 * over:
 *
 *   - ALIASING. `const c = _ctx; c.field` is invisible unless `c` is listed in
 *     the target's `receivers`. So are `Object.assign(_ctx, {...})`, a spread
 *     copy, a bracket access `_ctx['field']`, and the closure-capture shape
 *     described above. A FULLY aliased field reads as ZERO references — a
 *     warning; a field with mixed direct and aliased references keeps its
 *     direct classification, which can land in the failure bucket (#7464 N1) —
 *     the safe-direction claim holds only for the all-aliased case.
 *   - DESTRUCTURING. `const { field } = _ctx` is a read the classifier does not
 *     count. If a field's ONLY reader destructures, it reads as write-only and
 *     fails — a false positive, resolved by an allowlist entry naming the
 *     destructure site. The WRITE direction is the unsafe mirror (#7464 S2):
 *     `({ f: _ctx.field } = o)` and `[_ctx.field] = arr` classify as READS, so
 *     a field written only that way is invisibly rescued. No such write exists
 *     in the tree; a real parser is the honest fix.
 *   - SELF-REFERENTIAL RHS (#7464 S1). `_ctx.f = _ctx.f + 1` counts its own
 *     right-hand side as a read, so a field consumed only by its own
 *     read-modify-write never fails — partially negating the `++`-is-not-a-read
 *     rule above. Zero such writes exist in the tree today.
 *   - STRINGS. Comments are stripped, so a commented-out reader cannot mask a
 *     write-only field — dead readers are routinely left commented out, which
 *     is the whole point. String and template-literal CONTENT is deliberately
 *     left intact, because `${_ctx.field}` is a genuine read. A field name
 *     inside a quoted string spelled exactly `_ctx.field` would therefore read
 *     as a reference; no such string exists today.
 *   - TEST FILES ARE NOT SCANNED, on either side. A test asserting on a
 *     write-only field would otherwise mask it — which is not hypothetical:
 *     every mock context under `packages/app/src/__tests__/store/` carried
 *     `isSessionSwitchReplay: false` for the whole life of that bug. A field
 *     read only by a test is still write-only in production.
 *   - Multi-line references (`_ctx\n  .field`) and optional chaining
 *     (`_ctx?.field`) ARE handled: each file is matched as one string with
 *     newline-tolerant separators, never line by line. A line-anchored grep
 *     undercounts exactly this shape.
 *
 * And for the interface kind: a COMPUTED or index member (`[Symbol.iterator]: T`,
 * `[K]: T`, `[k: string]: T`) opens a nesting level before the member test is
 * reached, so it is silently skipped, not reported. A quoted key (`'a-b': T`)
 * IS reported as unread.
 *
 * And for the module-bindings kind specifically:
 *
 *   - STILL-UNREAD WRAPS (#7703). A declaration that wraps across lines is
 *     followed when the line ends in `: | & ? . <` (or `,` / `=`), or the next
 *     line starts with an operator (`? : | & . > = , * % ^ + -`, or
 *     `as` / `satisfies` / `instanceof` / `in`). A next line beginning with `(`,
 *     `[` or a backtick is NOT followed: JS continues across those, but in a
 *     semicolon-free file they also start a new statement, so the scan ends the
 *     declaration there. Any declarator after such a wrap is silently absent
 *     from the roster, with NO `unreadable` entry — "zero unreadable" is not
 *     "zero unread".
 *
 *   - SHADOWING (#7700). A local, parameter, catch binding, `for` head or
 *     function/class declaration sharing a module-level binding's name is
 *     DIFFERENT from it, and the scan used to read it as the binding. That was
 *     filed as "safe, it rescues", and only half of it is: a spurious READ
 *     rescues, but a spurious WRITE accuses — a module-level `let seen` that
 *     nothing touches, beside `function f() { let seen = 0; seen = 1 }`, was
 *     reported WRITE-ONLY, a FAILURE. Its mirror was the more insidious one: the
 *     DECLARING token (`(seen: number)`, `catch (seen)`, `for (let seen of
 *     xs)`) counted as a read and silently rescued a genuinely write-only
 *     binding whenever any function declared a parameter of that name.
 *
 *     `shadowScan` now finds the declarations. The declaring token is neither
 *     a read nor a write; a WRITE inside the scope of a shadowing declaration is
 *     dropped; a shadowed READ is KEPT. Keeping it is the deliberate half: a
 *     read that stays a read can only rescue, so a wrong scope can never turn
 *     into an accusation. The gap that remains is exactly that — a binding whose
 *     only reader is a same-named local's USE of it is rescued.
 *     Handled: let/const/var (lists, destructuring), function and arrow
 *     parameters (plain, destructured, defaulted, annotated, TS parameter
 *     properties, bare `x =>`), catch, `for` heads, function/class
 *     declarations and named expressions; TypeScript return types and generics
 *     are stepped over. `let`/`const` cover their whole block, `var` its
 *     function, a `for` head its loop. In a file that is not the binding's own
 *     module, a module-level declaration of the name covers the whole file.
 *     Limits, by direction:
 *       - rescue (wide, safe): `var` is function-scoped, a function TYPE's
 *         parameters read as a parameter list, an unmatched `{` runs to the
 *         end of the file, and a name in a binding pattern's key position is
 *         skipped only when followed by `:`.
 *       - accuse (narrow): an expression-bodied arrow wrapped in an unusual way
 *         ends early; a name buried in a NESTED default of a destructured
 *         parameter reads as its binder (a dropped read); a stray apostrophe in
 *         JSX text or a regex literal skews block ends in that file; `with`,
 *         `eval` and `new Function` bind names no scan can see. None occurs in
 *         the scanned targets, and each needs the shadowed name to be written
 *         inside the affected span.
 *   - A PRIVATE binding is scanned in its OWN module only, which is what the
 *     language guarantees and what stops a same-named local in an unrelated
 *     file from rescuing it. An EXPORTED binding is scanned across the whole
 *     target, with `import {…}` / `export {…}` clauses blanked first so a
 *     re-export line cannot count as a reader.
 *   - Two EXPORTED bindings sharing a name is a cannot-check, not a guess: a
 *     bare-identifier scan cannot tell them apart. Two PRIVATE ones are fine
 *     and exist today (`pending`, in two dashboard store modules).
 *   - WHICH NAMES ENTER THE ROSTER is its own axis, and the entries below it
 *     do not obey the rescue-only invariant stated at the end of this list.
 *     `let a = 1, b = 2` contributed only `a`, and a destructuring declaration
 *     contributed nothing at all, until #7533; a destructuring declaration
 *     whose SOURCE is a bare identifier or a dotted path still contributed
 *     nothing until #7688, because the alias rule read that source as the
 *     declarator's value. Those were missing COVERAGE. The mirror, now that
 *     they are admitted: a destructured binding whose only reader goes through
 *     the SOURCE — `const { cache } = ctx`, mutated as `cache.set(k, v)` and
 *     read only as `ctx.cache.get(k)` — has zero bare-identifier reads and is
 *     ACCUSED as write-only. That is a false positive, resolved by an allowlist
 *     entry naming the reader, and it is the same shape the interface kind's
 *     DESTRUCTURING entry above already concedes. It was reachable for a
 *     CALL-sourced pattern from #7533 onward; #7688 only extends it to the
 *     remaining spellings, so it is a pre-existing class being named here
 *     rather than a new one being introduced.
 *   - A mutator call in a concise arrow body (`() => m.clear()`) is not at
 *     statement position and reads as a READ — safe direction, still a gap.
 *   - IN-PLACE MUTATION IS SEEN ONE STEP DEEP. `o[k] = v;` and `o.field = v;`
 *     are writes of `o` (#7537), but `o.a.b = v;` and `o[i][j] = v;` are
 *     READS: what they store into is the object held in `o.a` / `o[i]`, not
 *     `o` — the same adjudication that makes `m.get(k).push(x)` a read of `m`.
 *     A binding mutated ONLY through a deeper chain is invisible. Rescue-only,
 *     so it cannot produce a false accusation; pinned in both directions.
 *   - …AND ONLY AT STATEMENT POSITION. `const x = (o[k] = v)` and
 *     `if ((o[k] = v))` mutate and are still READS, exactly as
 *     `const x = m.set(k, v)` is. Same rescue-only direction as the `++` rule
 *     above, and the same gap.
 *   - STATEMENT POSITION IS DECIDED WITHOUT A PARSE, so two shapes of it are
 *     out of model (#7554). An IDENTIFIER-terminated line does not begin a new
 *     statement here — `const a = b` then `m.clear()`, with no semicolons, is
 *     the same ASI as the `]` case the rule DOES accept, and it stays a read.
 *     Admitting it means knowing the trailing word is not an operator keyword
 *     (`new`, `as`, `await`, `of`, `typeof`, `instanceof`, …), and a
 *     hand-maintained keyword list beside a language that keeps adding
 *     contextual keywords is the shape docs/false-safety-guards.md catalogues.
 *     Measured before it was refused: that arm moves ZERO of the ~950
 *     references classified across both targets. A braceless `case`/`default`
 *     arm is out for the mirror reason — `:` is also a ternary and an object
 *     value, so the CHARACTER cannot be admitted and the keyword form needs a
 *     parse of the case expression. Zero live instances of either; both pinned.
 *   - A PREFIX INCREMENT THROUGH AN ACCESSOR — CLOSED by #7558, and kept here
 *     because what it establishes about the LIST outlives the entry.
 *     `++o[k]` reached `isWriteAt` through `INCDEC_BEHIND`, which is tested
 *     before either in-place rule and consults NEITHER the per-target flag nor
 *     the accessor scan — so on the INTERFACE kind, where in-place mutation is
 *     deliberately not a write, `++_ctx.map[k]` was counted as a write of
 *     `_ctx.map` while `_ctx.map[k] = v` and `_ctx.map[k]++` were reads. It now
 *     takes the same flag and the same statement gate as the other three
 *     spellings; `++o` itself is untouched, because no accessor follows it and
 *     it rebinds rather than mutating. (#7532 still owns the flag.)
 *
 *     EVERY CLASSIFIER ENTRY ON THIS LIST IS RESCUE-ONLY — a missed write,
 *     which can only lift a binding OUT of the failure bucket — SINCE #7700,
 *     WITH ONE NARROWED CAVEAT. The SHADOWING entry was the single exception: ANY
 *     shadowing local's WRITE was attributed to the binding it hid, an
 *     accusation. It is now a handful of named, rare shapes (the "accuse" limits
 *     under SHADOWING), not the general case; the rest of the entry is a choice
 *     of which error to make rather than a promise that scope detection is
 *     perfect. A shadowed write is
 *     dropped, so a wrong scope loses a write (rescue). A shadowed read is kept,
 *     so a wrong scope never loses a read (which would accuse). The invariant is
 *     load-bearing rather than decorative: an entry that ACCUSES turns a
 *     documented limit into a false red on real code. Each accuse-direction
 *     limit of the scope scan is a MISSED shadow of a rare shape, or a binder
 *     misread inside a nested default, and is named above rather than hidden.
 *
     The word CLASSIFIER is doing real work and was added by #7688's review.
 *     The invariant holds over the entries about how a REFERENCE is judged; it
 *     does not hold, and never did, over the roster-membership entry above —
 *     a name admitted to the roster whose every reader is out of model is
 *     accused, and that has been reachable since #7533. Stating it as though it
 *     covered the whole list is the comment-stronger-than-the-code shape this
 *     file catalogues.
 *
 *     NO CLASSIFIER RULE IS EXEMPT FROM THE FLAG ANY MORE, since #7691 settled
 *     the last one: the five in-place spellings now agree, which is a claim about
 *     the RULES. Whether anything can still ACCUSE is the question the paragraph
 *     above answers — through the classifier, nothing known does.
     `DELETE_BEHIND` was tested before the flag and before the statement
 *     gate, so `delete o[k]` was a write on both kinds unconditionally. `delete
 *     o` on a bare binding is a strict-mode SyntaxError and every scanned file
 *     is an ES module, so that rule only ever fires THROUGH AN ACCESSOR —
 *     there was no direct-delete case it could have been correct about, and it
 *     was the one thing that could still falsify the paragraph above.
 *
 *     #7537 adjudicated it as a genuine mutation rather than an oversight,
 *     which is true and was never the question. `o[k] = v` is a genuine
 *     mutation too; the flag exists to say whether a TARGET counts mutations
 *     of the HELD object as writes of the binding, and five spellings of one
 *     event were answering that question four different ways. `delete` now
 *     takes the same flag, the same one-accessor-step invariant and the same
 *     statement-position gate as `o[k] = v`, `o[k] += 1`, `o[k]++` and
 *     `++o[k]` — so `delete o.a.b` and `if (delete o[k])` are reads, on both
 *     columns, exactly as their siblings are.
 *
 *     Measured behaviour-neutral on the shipped config, per BINDING rather
 *     than per summary: both targets set the flag ON today, and a `--verbose`
 *     diff against main is byte-identical. The asymmetry was latent, which is
 *     why it survived three issues — and why it was worth closing before a
 *     `delete _ctx.map[k]` appeared and turned it into a false red.
 *
 *     This needed `atStatementStart` to learn that `delete` is a prefix
 *     operator, like `++` and `--`. Without that the walk lands on the `e` of
 *     the keyword, a plain `delete o[k];` answers FALSE, and gating on it
 *     would have made the delete write bucket UNREACHABLE rather than
 *     narrower — the unfailable-by-construction shape #7467, #7537 and #7553
 *     each closed for a different spelling.
 *
 *     The first
 *     push of #7560 wrote the claim while breaking it twice, and review caught
 *     both: `INCDEC_AHEAD` crossed a line terminator, so `o[k]` ⏎ `++x` — two
 *     statements, because postfix `++` is a restricted production — was filed
 *     as a write of `o` (F1); and `wordEndingAt` checked for the `.` of a
 *     member access only when it sat hard against the keyword, so `o.` ⏎ `else`
 *     and `o. else` introduced a phantom statement (F5). Both are fixed here
 *     and pinned in both directions, which is what makes the sentence true
 *     again. A third, `/` admitted to `PRIMARY_EXPRESSION_END`, would have
 *     re-broken it silently — a whole-set pin now stops that (F2).
 *   - A PARENTHESISED OR ASSERTED BASE IS A READ. `(o)[k] = v`, `o![k] = v`,
 *     `o!.field = v`, `(o as T)[k] = v` and `(<T>o)[k] = v` all classify as
 *     reads, because the accessor scan starts at the character after the
 *     IDENTIFIER and finds `)`, `!` or ` as`. The TS non-null assertion is the
 *     plausible one in a TypeScript store; none occurs on the roster today.
 *     Rescue-only (#7548 F3).
 *   - THE READ-SIDE GAPS BELOW GREW TEETH WITH #7537. While `gitOneshotTimers`
 *     and `_prevMessageCounts` had ZERO writes they were unfailable, so a read
 *     this classifier cannot count was harmless for them; now that they have
 *     writes, an uncounted read puts them in the FAILURE bucket — a false
 *     accusation rather than a rescue. The sharpest uncounted read is the
 *     SPREAD: `{ ...o }` and `[...o]` yield ZERO references, because the
 *     `(?<![\w$.])` lookbehind rejects the `.` of `...`. Not live — all four
 *     moved bindings keep 1-5 direct reads (2, 1, 5 and 5) — but the ALIASING
 *     and DESTRUCTURING bullets above are now load-bearing for the binding
 *     kind in a way they were not (#7548 F5).
 *   - AN INDEX EXPRESSION LONGER THAN THE ACCESSOR WINDOW hides its own `=`.
 *     The scan reads a fixed 256 bytes past the reference — wider than the
 *     64-byte operator windows, because an index expression is arbitrary
 *     source rather than a stripped comment. Nothing in the tree is close;
 *     something longer would classify as a read. Pinned on both sides of 256.
 *   - THE INTERFACE KIND CLASSIFIES NEITHER IN-PLACE SHAPE AS A WRITE.
 *     `_ctx.map[k] = v` and `_ctx.set.clear()` are reads of `_ctx.map` /
 *     `_ctx.set`, because both rules ride the one per-target flag and it is
 *     off there. A decision, not an oversight: a context field is a
 *     reassignable property, so `_ctx.field = …` already reaches the failure
 *     bucket for it, which is the argument that forced the rule on `const`
 *     bindings. #7532 owns turning it on, and now owns both shapes.
 *     `delete _ctx.map[k]` rides the same flag since #7691, so it is a write
 *     on both kinds only because both targets set the flag ON today. Until
 *     then the `delete` rule was older than either and consulted neither the
 *     flag nor statement position, which made it the one in-place shape that
 *     could ACCUSE on a target that had deliberately opted out. The DIRECT
 *     form is a different event and is unchanged: `delete _ctx.field` removes
 *     the field, so it is a write exactly as `_ctx.field = v` is.
 *
 * ALLOWLIST
 * ---------
 * A name that is genuinely exempt — write-only on purpose, or referenced only
 * in a way this lint does not scan — goes in its target's `allow` map WITH a
 * justification string. An entry with an empty justification is refused, and so
 * is a STALE entry: one naming something no longer in the roster, or one whose
 * subject has since gained a reader. An allowlist that cannot expire is a
 * second way to be wrong quietly.
 *
 * Keys are the roster key: a bare field name for the interface kind,
 * `<declaring file>::<binding>` for the module-bindings kind (two modules may
 * declare the same private name). The two entries that exist today are the
 * dashboard's `_testQueueInternals` and `_testMessageHandler` — exported
 * surfaces whose only consumers are test files, which are deliberately not
 * scanned.
 *
 * FAIL-LOUD
 * ---------
 * Every "cannot check" is exit 2, never exit 0: a missing declaring file, an
 * interface that is not found (renamed, moved, converted to a type alias), an
 * unterminated interface body, an interface that yields ZERO fields, a
 * module-bindings target that discovers NO declaring file or extracts ZERO
 * bindings, two exported bindings sharing a name, a scan root with no source
 * files, or a bad allowlist entry. "Could not check" and "nothing to check"
 * must never be the same observable outcome (docs/false-safety-guards.md).
 *
 * Usage:
 *   node scripts/lint-write-only-ctx-fields.mjs [--root <dir>] [--verbose] [--quiet]
 *
 * Exit: 0 clean · 1 write-only state · 2 cannot check.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isEntryPoint } from './lib/is-entry-point.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The state under guard.
 *
 * TWO KINDS, ONE CORE. Both read a roster of names out of a declaring file and
 * classify every reference to those names across a scan set, using the SAME
 * comment stripper, the same 64-byte classification windows, the same
 * statement-position rule, the same test-path exclusion, the same allowlist
 * hygiene and the same fail-loud posture. Exactly two things differ, and they
 * are the two things that genuinely differ in the code:
 *
 *   kind: 'interface'        Roster: the members of a named `interface`.
 *                            Reference shape: `<receiver>.<field>`.
 *                            The app store keeps every resettable
 *                            per-connection value on one context object, so
 *                            the interface IS the roster.
 *
 *   kind: 'module-bindings'  Roster: module-level `let`/`const` STATE declared
 *                            in each discovered file.
 *                            Reference shape: a BARE identifier.
 *                            The dashboard store has no context object — the
 *                            same per-connection state lives in module-level
 *                            bindings spread across
 *                            `packages/dashboard/src/store/` (#7467).
 *
 * A second hand-written copy of a classifier is the drift this repo keeps
 * paying for, and this lint exists to catch one flavour of it. So the second
 * detector is a second TARGET KIND inside this file rather than a sibling
 * script: `stripComments`, `atStatementStart`, the assignment/inc-dec
 * predicates, the allowlist hygiene, the failure/warning split, the stats and
 * every exit code are shared verbatim.
 */
export const TARGETS = [
  {
    id: 'app/MessageHandlerContext',
    kind: 'interface',
    declFile: 'packages/app/src/store/message-handler.ts',
    interfaceName: 'MessageHandlerContext',
    followExtends: true,
    receivers: ['_ctx', 'ctx'],
    scanDirs: ['packages/app/src'],
    // ON here too since #7532, and the decision is recorded rather than
    // inherited. The dashboard kind NEEDS this flag — a `const` cannot be
    // reassigned, so without it write-only is unreachable for every
    // `const _x = new Map()`. The interface kind never needed it: a context
    // field IS reassignable, so `_ctx.f = v` already reaches the failure
    // bucket. "Did not need it" is not "should not have it", and the
    // difference had hardened into documented semantics that nothing had
    // chosen.
    //
    // What it buys: the #7421 class for a field that HOLDS a container.
    // `_ctx.replayingSessions.add(id)` plus `.clear()` with no `.has()`
    // anywhere is state populated and emptied and never consulted. It was
    // rescued by its own reset assignment, so it was never JUDGED on whether
    // anything reads the container's contents; now it is.
    //
    // What it costs, stated because it is real: the read-side gaps in WHAT IT
    // CANNOT SEE now have teeth here too. A field whose only reader is a
    // SPREAD (`{ ..._ctx.set }` yields zero references) would be called
    // write-only. Measured before flipping it: 16 fields, 16 read, 0
    // write-only — identical to the flag OFF, so nothing live depends on the
    // difference and the risk is future-only.
    inPlaceMutationIsWrite: true,
    // field: 'why it is legitimately write-only'
    allow: {},
  },
  {
    id: 'dashboard/store-module-state',
    kind: 'module-bindings',
    // Every non-test source under these directories contributes its
    // module-level state to the roster. A hardcoded LIST of files here would
    // be the "hardcoded list beside a growing set" shape catalogued in
    // docs/false-safety-guards.md — a new store file would be silently out of
    // scope, and the lint would stay green while checking less. Discovery is a
    // directory walk; a walk that finds no file, or a roster that comes out
    // empty, is a cannot-check.
    declDirs: ['packages/dashboard/src/store'],
    scanDirs: ['packages/dashboard/src'],
    // Mutating a `const` container in place is the only WRITE shape a `const`
    // binding has — it can never be reassigned. Without this the write-only
    // class would be UNREACHABLE for every `const _x = new Map()` (#7467) and
    // every `const o: Record<string, T> = {}` (#7537) in the roster. Both
    // shapes ride this one flag: a MUTATOR CALL (`m.set(k, v);`) and an INDEX
    // or PROPERTY ASSIGNMENT (`o[k] = v;`, `o.field = v;`), each at statement
    // position — see MUTATORS and assignsThroughAccessor below for the rule
    // that keeps `if (m.delete(k))` and `const x = (o[k] = v)` reads.
    inPlaceMutationIsWrite: true,
    // '<declaring file>::<binding>': 'why it is legitimately unreferenced'
    allow: {
      'packages/dashboard/src/store/message-handler.ts::_testQueueInternals':
        'A test-only export, consumed 12 times in ' +
        'packages/dashboard/src/store/store.test.ts and nowhere else. Its one ' +
        'non-test mention is the pass-through re-export on connection.ts:59, ' +
        'which blankModuleClauses deliberately does not count as a read — a ' +
        're-export forwards a name, it does not consume it. This lint scans no ' +
        'test file on either side, so the binding reads as zero references ' +
        'rather than as state. Stale-checked: a production reader refuses the ' +
        'entry.',
      'packages/dashboard/src/store/message-handler.ts::_testMessageHandler':
        'A test-only export — the handler surface, so the dashboard suite can ' +
        'drive it directly. Consumed by store.test.ts (~60 call sites) AND by ' +
        'permission-expired-retires-card.test.ts:38,101; forwarded, not ' +
        'consumed, by the same connection.ts:59 re-export. Same reasoning as ' +
        '_testQueueInternals above.',
    },
  },
]

const SOURCE_EXT = ['.ts', '.tsx']

// A test file's references are excluded from BOTH sides — see the header.
const TEST_PATH = /(^|[/\\])__tests__[/\\]|\.(test|spec)\.[cm]?tsx?$/

// ---------------------------------------------------------------------------
// Comment stripping
// ---------------------------------------------------------------------------

// A `/` starts a REGEX literal (rather than a division) when the last
// significant character is one of these, or the last identifier was one of the
// keywords below. Getting this wrong is what would blank a live line: a naive
// stripper reads `/a\/\/b/` as a `//` comment and erases the rest of the line.
const REGEX_MAY_FOLLOW = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*',
  '%', '~', '^', '<', '>', '\n',
])
const REGEX_MAY_FOLLOW_WORD = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'instanceof', 'new', 'delete',
  'void', 'do', 'else', 'yield', 'await',
])

/**
 * Blank out `//` and block comments, preserving every byte offset and line
 * break so reported line numbers still match the file on disk.
 *
 * Strings, template literals and regex literals are lexed only well enough to
 * avoid mistaking their contents for a comment start; their content is left
 * untouched. `${...}` inside a template literal is treated as string content,
 * so a `//` comment written inside an interpolation is not stripped — an
 * accepted, documented gap.
 */
export function stripComments(text) {
  const out = text.split('')
  const blank = (from, to) => {
    for (let i = from; i < to && i < out.length; i++) {
      if (out[i] !== '\n') out[i] = ' '
    }
  }
  let i = 0
  let lastSignificant = '\n'
  let lastWord = ''
  while (i < text.length) {
    const c = text[i]
    const next = text[i + 1]
    if (c === '/' && next === '/') {
      let j = i + 2
      while (j < text.length && text[j] !== '\n') j++
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && next === '*') {
      let j = i + 2
      while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j++
      j = Math.min(j + 2, text.length)
      blank(i, j)
      i = j
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === c) { j++; break }
        // Review on #7464 (S3): a raw '\'' or '"' span cannot cross a newline
        // in JS/TS. Without this stop, a lone JSX apostrophe opened a blind
        // span that swallowed following lines (live case: CreateSessionModal).
        if (c !== '`' && text[j] === '\n') break
        j++
      }
      i = j
      lastSignificant = c
      lastWord = ''
      continue
    }
    if (c === '/' && (REGEX_MAY_FOLLOW.has(lastSignificant) || REGEX_MAY_FOLLOW_WORD.has(lastWord))) {
      let j = i + 1
      let inClass = false
      while (j < text.length) {
        const d = text[j]
        if (d === '\\') { j += 2; continue }
        if (d === '\n') break
        if (d === '[') inClass = true
        else if (d === ']') inClass = false
        else if (d === '/' && !inClass) { j++; break }
        j++
      }
      i = j
      lastSignificant = '/'
      lastWord = ''
      continue
    }
    if (/\s/.test(c)) {
      // Whitespace does NOT reset `lastWord`: `return /re/` must still see the
      // keyword. It does reset `lastSignificant` on a newline so a regex at the
      // start of a line is recognised.
      if (c === '\n') lastSignificant = '\n'
      i++
      continue
    }
    lastWord = /[A-Za-z_$]/.test(c) || (lastWord !== '' && /[\w$]/.test(c)) ? lastWord + c : ''
    lastSignificant = c
    i++
  }
  return out.join('')
}

// ---------------------------------------------------------------------------
// Interface field extraction
// ---------------------------------------------------------------------------

export class CannotCheckError extends Error {}

function interfaceBody(text, name) {
  const decl = new RegExp(`(?:^|[^\\w$])interface\\s+${name}\\b`, 'm')
  const m = decl.exec(text)
  if (!m) {
    throw new CannotCheckError(
      `interface ${name} not found — renamed, moved, or converted to a type alias? ` +
      'This lint cannot check what it cannot find.',
    )
  }
  const open = text.indexOf('{', m.index + m[0].length)
  if (open === -1) throw new CannotCheckError(`interface ${name}: no opening brace found`)
  const header = text.slice(m.index, open)
  const extendsMatch = /\bextends\s+([^{]+)/.exec(header)
  const bases = extendsMatch
    ? extendsMatch[1].split(',').map((s) => s.trim().replace(/<.*$/, '')).filter(Boolean)
    : []

  let depth = 0
  let close = -1
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) { close = i; break }
    }
  }
  if (close === -1) {
    throw new CannotCheckError(`interface ${name}: unterminated body (unbalanced braces)`)
  }
  return { body: text.slice(open + 1, close), bases }
}

/**
 * `extractInterfaceFields` plus the members it could not read.
 *
 * Returns `{ fields, unparsed }`. `unparsed` is the interface kind's
 * counterpart of the module-bindings `unreadable` channel (#7703): a depth-0
 * member that is neither a `name:` field nor one of the shapes that are
 * deliberately not state (method / accessor / call / index signatures, or the
 * continuation of a member that wraps across lines). Before this it was DROPPED
 * with nothing said, so a refactor that made `MessageHandlerContext` members
 * unparseable shrank the roster and the run stayed green over what remained —
 * the erosion #7689 closed for module bindings, still open one kind over.
 *
 * Each `unparsed` entry is the member's text, whitespace-collapsed and cut to
 * 80 characters.
 *
 * @throws {CannotCheckError} if the interface is absent, unterminated, or
 *   yields zero fields.
 */
export function extractInterfaceFieldsDetailed(text, name, { followExtends = false, _seen = new Set(), _top = true } = {}) {
  if (_seen.has(name)) return { fields: [], unparsed: [] }
  _seen.add(name)
  const stripped = stripComments(text)
  const { body, bases } = interfaceBody(stripped, name)

  const fields = []
  const unparsed = []
  let depth = 0
  // Type-argument nesting. `Map<string,\n number>` has a comma and a newline at
  // brace depth 0 that are NOT member separators; counting them as such made
  // `number>` look like a member start. `>` closes only when one is open and it
  // is not the tail of `=>`, so an arrow type never unbalances it.
  let angle = 0
  let atMemberStart = true
  // The last significant character, to tell a member that WRAPS onto this line
  // (`foo:\n  string`, `A |\n  B`) from one that starts here.
  let prevSig = ''
  const member = /(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*\??\s*:/y
  // Not state: methods (`foo(): void`, `foo?<T>(): void`, `new (): X`) and
  // accessors (`get foo(): T`). Brace-led members — index `[k: string]: T`,
  // call `(x): T` — never reach the test, they open a nesting level first.
  const nonField = /(?:(?:get|set)\s+)?[A-Za-z_$][\w$]*\s*\??\s*[(<]/y
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '{' || c === '(' || c === '[') { depth++; atMemberStart = false; prevSig = c; continue }
    if (c === '}' || c === ')' || c === ']') { depth--; atMemberStart = false; prevSig = c; continue }
    if (c === '<') angle++
    else if (c === '>' && angle > 0 && body[i - 1] !== '=') angle--
    if (depth === 0 && angle === 0 && (c === ';' || c === ',' || c === '\n')) {
      atMemberStart = true
      if (c !== '\n') prevSig = c
      continue
    }
    if (/\s/.test(c)) continue
    if (depth === 0 && angle === 0 && atMemberStart) {
      // `prevSig === ''` is the very first member, which cannot be a wrap —
      // and `''` is a substring of everything, so it must be excluded by hand.
      const wraps = (prevSig !== '' && (':|&?='.includes(prevSig) || prevSig === '=>')) ||
        c === '|' || c === '&' || c === '?' || c === ':'
      if (!wraps) {
        member.lastIndex = i
        const m = member.exec(body)
        if (m) fields.push(m[1])
        else {
          nonField.lastIndex = i
          if (!nonField.test(body)) {
            let end = body.slice(i).search(/[;\n]/)
            end = end === -1 ? body.length : i + end
            unparsed.push(body.slice(i, end).replace(/\s+/g, ' ').trim().slice(0, 80))
          }
        }
      }
    }
    atMemberStart = false
    // A string or template literal TYPE is stepped over whole, AFTER the
    // member-start test above so a quoted key still gets judged. Without it a
    // `<` inside `a: '<'` leaves `angle` above zero for the rest of the body
    // and every later member silently vanishes (#7703 review). The same
    // `literalEnd` the module-bindings scan uses; only called on a quote, never
    // on `/`, whose branch scans backwards over the whole text.
    if (c === '"' || c === "'" || c === '`') {
      const e = literalEnd(body, i)
      if (e > i) i = e - 1
      prevSig = c
      continue
    }
    prevSig = c === '>' && body[i - 1] === '=' ? '=>' : c
  }
  // FAIL CLOSED. Every nesting counter must be back at zero at the end of the
  // body; if not, the scan lost its place somewhere and the roster is short by
  // an unknown amount — reported rather than returned as if complete.
  if (angle !== 0 || depth !== 0) {
    unparsed.push(`<unbalanced body: angle=${angle}, depth=${depth}>`)
  }

  let all = fields
  let allUnparsed = unparsed
  if (followExtends) {
    for (const base of bases) {
      // Only a base declared in THIS file can be followed. One imported from
      // another module contributes nothing and is not an error: it is out of
      // this target's scope, not unreadable.
      try {
        const b = extractInterfaceFieldsDetailed(text, base, { followExtends, _seen, _top: false })
        all = all.concat(b.fields)
        allUnparsed = allUnparsed.concat(b.unparsed)
      } catch (err) {
        if (!(err instanceof CannotCheckError)) throw err
      }
    }
  }
  const unique = [...new Set(all)]
  if (_top && unique.length === 0) {
    throw new CannotCheckError(
      `interface ${name} yielded ZERO fields. Either it is empty or the extractor no ` +
      'longer understands its shape — both are "cannot check", not "clean".',
    )
  }
  return { fields: unique, unparsed: allUnparsed }
}

/**
 * Property names declared directly on `name`'s body (depth 0 of that body).
 *
 * Method signatures (`foo(): void`), index signatures and members of nested
 * object types are all skipped: only `name:`/`name?:` at the top level of the
 * body is a state field. A member this cannot classify is NOT in the return
 * value and NOT reported here — use `extractInterfaceFieldsDetailed` for the
 * `unparsed` list; `analyzeInterfaceTarget` does.
 *
 * @throws {CannotCheckError} if the interface is absent, unterminated, or
 *   yields zero fields.
 */
export function extractInterfaceFields(text, name, opts = {}) {
  return extractInterfaceFieldsDetailed(text, name, opts).fields
}

// ---------------------------------------------------------------------------
// Reference classification
// ---------------------------------------------------------------------------

const ASSIGN_AHEAD = /^\s*(?:=(?![=>])|\+=|-=|\*\*=|\*=|\/=|%=|<<=|>>>=|>>=|&&=|\|\|=|\?\?=|&=|\|=|\^=)/

/**
 * A POSTFIX `++`/`--` following the reference — and it may NOT cross a line
 * terminator, which is the one place these three regexes deliberately differ
 * (#7560 F1).
 *
 * `UpdateExpression : LeftHandSideExpression [no LineTerminator here] ++` is a
 * RESTRICTED PRODUCTION. So this —
 *
 *     o[k]
 *     ++x;
 *
 * — is not `o[k]++` at all: ASI ends the statement after `o[k]`, and the `++`
 * belongs to `++x` on the next line. `o[k]` is a READ. A `\s*` here matched
 * across the newline and filed it as a WRITE, which is the ACCUSE direction —
 * a binding whose only other reference is that read would be reported
 * write-only, and this lint's whole contract is that its gaps rescue rather
 * than accuse. Caught on review of #7553, and it applies to the BARE form
 * (`n` ⏎ `++x`) exactly as it does through an accessor, so the restriction
 * lives in the shared regex rather than in the accessor predicate. Fixing only
 * the accessor path would have left one operator with two behaviours in two
 * spellings — the shape this PR exists to remove.
 *
 * The other two rightly DO cross a newline, and the asymmetry is the grammar's,
 * not a preference:
 *   - `ASSIGN_AHEAD`  — an assignment operator is not a restricted production.
 *     `o[k]` ⏎ `= v` is one statement, and the `=` must be seen.
 *   - `INCDEC_BEHIND` — a PREFIX `++` is `++ UnaryExpression` with no
 *     [no LineTerminator] clause, so `++` ⏎ `n` is one expression.
 * Only the postfix form is restricted. All three directions are pinned.
 *
 * `[^\S\n\r\u2028\u2029]` is "whitespace that is not a line terminator" —
 * the four the spec lists, not just `\n`.
 */
const INCDEC_AHEAD = /^[^\S\n\r\u2028\u2029]*(?:\+\+|--)/
const INCDEC_BEHIND = /(?:\+\+|--)\s*$/
/**
 * An ACCESSOR immediately follows the reference — `o[k]` or `o.f`.
 *
 * Newline-tolerant for the same reason `ASSIGN_AHEAD` is: member access is not
 * a restricted production, so `o` ⏎ `[k]` and `o` ⏎ `.f` are one expression.
 * Only the POSTFIX increment is restricted, and that is `INCDEC_AHEAD`'s
 * problem, not this one.
 *
 * `?.` is deliberately NOT accepted, matching `accessorStepEnd`. This predicate
 * only ever runs where a MUTATION target is being identified, and optional
 * chaining can never be one: `++o?.f` and `o?.f = 1` are both SyntaxErrors
 * ("Invalid left-hand side"). Accepting it described a shape no valid program
 * can contain — harmless, but a predicate that claims reach it cannot have is
 * the same overclaim this file exists to catch (#7692 review).
 *
 * Optional chaining in a READ is unaffected and still counted: `_ctx?.field`
 * is matched by `classifyReferences`'s receiver regex, which is a different
 * predicate with a different job.
 */
const ACCESSOR_AHEAD = /^\s*[.[]/
/**
 * An OPTIONAL chain follows — `o?.f`, `o?.[k]`. Never a mutation target, in any
 * spelling: `++o?.f`, `o?.f++` and `o?.f = 1` are all SyntaxErrors. The postfix
 * form was already a read (`accessorStepEnd` refuses `?.`, pinned at
 * "o?.field++; is a READ"); this makes the PREFIX form agree instead of
 * inheriting the bare-binding answer.
 */
const OPTIONAL_CHAIN_AHEAD = /^\s*\?\./
const DELETE_BEHIND = /\bdelete\s+$/

/**
 * Member names whose call MUTATES the receiver in place.
 *
 * Needed only by the module-bindings kind. A `const` binding cannot be
 * reassigned, so a mutation through it is the only write shape it has; without
 * this rule a `const m = new Map()` would have zero writes by construction and
 * could never reach the failure bucket at all.
 *
 * SCOPE, stated precisely because the first draft of this comment overclaimed
 * it (#7530 F1): THIS list recovers the failure bucket for containers mutated
 * by a METHOD CALL — `Map`, `Set`, `Array`. The other half of in-place
 * mutation, INDEX and PROPERTY ASSIGNMENT (`o[k] = v`, `o.field = v`), is
 * `assignsThroughAccessor` below (#7537); a plain object or `Record` populated
 * only that way was unfailable until it landed. The two are separate
 * predicates behind the same per-target flag, so neither is the whole rule.
 *
 * The return values (`Map.prototype.delete`'s boolean, `push`'s new length,
 * `pop`'s element) are exactly why the statement-position rule below applies:
 * `m.delete(k);` discards it and is a write, `if (m.delete(k))` consumes it and
 * is a read.
 */
const MUTATORS = ['set', 'add', 'clear', 'delete', 'push', 'unshift', 'pop', 'shift', 'splice']
const MUTATOR_AHEAD = new RegExp(`^\\s*\\??\\s*\\.\\s*(?:${MUTATORS.join('|')})\\s*\\(`)

/**
 * How far past a reference to look for the `=` of an INDEX or PROPERTY
 * assignment — `o[k] = v`, `o.field = v`.
 *
 * The operator windows in `isWriteAt` are 64 bytes because the only thing that
 * can widen the gap between a reference and its operator there is a stripped
 * comment (#7464 C1). This one is different in kind: an index EXPRESSION is
 * arbitrary source, so `o[session.id ?? FALLBACK_SESSION_ID] = v` puts as much
 * text as it likes between `o` and its `=`, and 64 would be a window chosen for
 * a reason that does not apply. 256 clears every index expression in the tree
 * several times over; one longer than that reads as a READ, which is the
 * rescue direction. Both sides are pinned.
 *
 * ONE window, FOUR accessor predicates: `o[k] = v` (#7537), `o[k]++` (#7553),
 * `delete o[k]` (#7691) and `++o[k]` (#7558) are separated from their operator
 * — or from the end of the expression — by the same arbitrary index
 * expression, so a second number here would be a second thing to drift. Both
 * sides of 256 are pinned for each.
 */
const ACCESSOR_ASSIGN_WINDOW = 256

/**
 * How far into `after` ONE accessor step reaches — `[…]` or `.name` — or -1
 * when the text does not begin with exactly one such step.
 *
 * `after` is the already comment-stripped text following a reference, normally
 * `ACCESSOR_ASSIGN_WINDOW` bytes of it. This is the SCAN both accessor
 * predicates share: `assignsThroughAccessor` asks what operator sits past the
 * step, `incrementsThroughAccessor` asks the same question one operator over.
 * #7537 fixed the first and #7553 the second, and the second existed at all
 * because the scan was private to the first — the offset was computed and then
 * thrown away. Returning it is what makes ONE scan answer both, instead of a
 * second hand-written copy of the bracket matcher.
 *
 * EXACTLY ONE accessor step counts, and that is the same adjudication the
 * mutator rule already makes for `m.get(k).push(x)` — a READ of `m`, because
 * what gets mutated is the object `m.get(k)` returned, not `m`. By the same
 * reasoning `o.a.b = v` and `o[i][j]++` store into / mutate the object held in
 * `o.a` / `o[i]`; `o` itself is only read to reach it. Only the single step
 * that lands IN `o` is a write of `o`.
 *
 * `?.` is deliberately not accepted: assigning through an optional chain
 * (`o?.k = v`) is a SyntaxError, so a branch for it could never be exercised by
 * any input — an untestable refinement is worse than no refinement. `o?.k++`
 * is a SyntaxError for the same reason (an optional chain is not a valid
 * assignment target), so the exclusion is right for both predicates.
 *
 * A window that runs out mid-index (an unbalanced `[`) returns -1: the shape is
 * unproven, and unproven must not read as a write.
 */
function accessorStepEnd(after) {
  let i = 0
  const skipSpace = () => { while (i < after.length && /\s/.test(after[i])) i++ }
  skipSpace()
  if (i >= after.length) return -1
  if (after[i] === '.') {
    i++
    skipSpace()
    if (!/[A-Za-z_$]/.test(after[i] ?? '')) return -1
    i++
    while (i < after.length && /[\w$]/.test(after[i])) i++
  } else if (after[i] === '[') {
    i++
    let depth = 1
    while (i < after.length && depth > 0) {
      const c = after[i]
      // A `]` inside a string is not a closing bracket: `o['a]b'] = v`.
      if (c === '"' || c === "'" || c === '`') {
        const quote = c
        i++
        while (i < after.length) {
          if (after[i] === '\\') { i += 2; continue }
          if (after[i] === quote) { i++; break }
          i++
        }
        continue
      }
      if (c === '[') depth++
      else if (c === ']') depth--
      i++
    }
    if (depth !== 0) return -1
  } else {
    return -1
  }
  return i
}

/**
 * Is the text immediately after a reference `[...] <assign>` or `.name
 * <assign>` — i.e. is the reference the BASE of an index or property
 * assignment (#7537)?
 *
 * `after` is the already comment-stripped text following the reference,
 * normally `ACCESSOR_ASSIGN_WINDOW` bytes of it.
 */
export function assignsThroughAccessor(after) {
  const i = accessorStepEnd(after)
  return i >= 0 && ASSIGN_AHEAD.test(after.slice(i))
}

/**
 * Is the text immediately after a reference `[...]++` / `[...]--` or `.name++`
 * / `.name--` — i.e. is the reference the BASE of a POSTFIX increment or
 * decrement (#7553)?
 *
 * The same blind spot #7537 fixed, one operator over. `INCDEC_AHEAD` in
 * `isWriteAt` is tested against text that for `o[k]++` begins with `[`, so it
 * never reaches the `++`; the PREFIX form `++o[k]` was a write only because
 * `INCDEC_BEHIND` matches the operator on the other side of the identifier.
 * The result was one mutation with three spellings and two classifications on
 * the same binding, and a `const counts: Record<string, number> = {}` mutated
 * only by `counts[k]++` had zero writes by construction — unfailable however
 * dead it became, which is the exact property #7537 exists to remove.
 *
 * Only POSTFIX is asked here. Prefix through an accessor is already a write via
 * `INCDEC_BEHIND`, which is checked first and does not consult this predicate.
 */
export function incrementsThroughAccessor(after) {
  const i = accessorStepEnd(after)
  return i >= 0 && INCDEC_AHEAD.test(after.slice(i))
}

/**
 * IS THIS THE LAST ACCESSOR STEP? — i.e. does the operation target what the
 * binding HOLDS, one step out, rather than something deeper?
 *
 *   ++o[k]      ++o.f      delete o[k]      delete o.f      -> yes
 *   ++o.a.b     ++o[i][j]  delete o.a.b     delete o[i][j]  -> no, `o` is READ
 *
 * Two callers ask it, and the docblock opened "A PREFIX increment" until #7691
 * gave it the second. The increment-specific reasoning below is kept because it
 * is where the rule was derived, not because it is the only case.
 *
 * The mirror of `incrementsThroughAccessor`. That one asks what sits PAST the
 * accessor step and finds the operator there; a prefix `++` sits on the other
 * side of the identifier, so there is no operator to find and the question
 * becomes whether the step is the LAST one.
 *
 * That distinction is the ONE-ACCESSOR-STEP invariant, and it is why this is a
 * predicate rather than a regex. `++o.a.b` mutates `o.a`, not `o` — `o` is only
 * read to reach it — exactly as `o.a.b++` and `o.a.b = v` do, both of which
 * already read `o` because their predicates look for the operator immediately
 * past ONE step and do not find it. Testing only the FIRST character skipped
 * that invariant and made the prefix form the odd one out again, one accessor
 * level deeper than #7558 — the same accuse direction, since with the flag ON
 * `++o.a.b` became a write of `o` while its two siblings stayed reads
 * (#7692 review).
 *
 * A `(` past the step is refused for the same reason: `++o.f()` increments a
 * CALL RESULT, which is not a reference — it throws at runtime and TypeScript
 * rejects it — so `o` is read there, as it is in `o.f()++`. For the DELETE
 * caller the reason differs and the answer is the same: `delete o.f()` is legal
 * and deletes nothing, so `o` is read there too.
 *
 * NAMED FOR THE QUESTION, not for one caller, since #7691: `delete` asks the
 * identical thing. `delete o[k]` removes a property OF what `o` holds, while
 * `delete o.a.b` removes one from what `o.a` holds and only READS `o` — the
 * same one-step invariant, and the same reason a second copy of it would be
 * the drift this file exists to catch. It was `incrementsIntoAccessor` while
 * increments were its only caller.
 */
export function mutatesAtFirstAccessorStep(after) {
  const i = accessorStepEnd(after)
  // `?.` CONTINUES the chain, so it belongs in this set (#7699 review). Without
  // it `delete o.a?.b` reads as a one-step mutation and is filed as a write of
  // `o`, when what it removes is a property of `o.a` — the accuse direction,
  // and inconsistent with the `delete o.a.b` it is spelled beside.
  //
  // The bug predates this function's second caller and was UNREACHABLE through
  // the first: `++o.a?.b` is a SyntaxError (`node --check` rejects it), so no
  // increment could ever land here. `delete o.a?.b` is legal, so reusing the
  // predicate for `delete` is what made it reachable — a latent hole becoming
  // live by acquiring a caller, which is worth the sentence.
  //
  // `\?\.` and not a bare `?`: `delete o.a ? x : y` parses as
  // `(delete o.a) ? x : y` and IS a one-step mutation of `o`, so a ternary must
  // stay a write. The one shape this gets wrong is `?.` followed by a digit,
  // which the spec says is a ternary and not an optional chain — it reads as a
  // continuation and yields a READ, the rescue direction.
  return i >= 0 && !/^\s*(?:\?\.|[.[(])/.test(after.slice(i))
}

// A statement's left edge: the last significant character before the reference
// closed the previous statement (or there is none). `)` is in the set for
// `if (x) n++;` and `for (;; n++)`. `=`, `>` (an arrow's concise body), `(`,
// `[`, `,` and a word such as `return` are NOT — which is precisely the
// difference between an increment whose value is discarded and one whose value
// is consumed.
const STATEMENT_BOUNDARY = new Set(['', ';', '{', '}', ')'])

/**
 * The KEYWORDS that introduce a statement with nothing but whitespace between
 * them and it (#7554).
 *
 * Every other statement-introducing construct already ends in a character the
 * set above carries — `if (…)`, `for (…)`, `while (…)`, `catch (…)` end in
 * `)`, and `try` / `finally` / a block end in `{` or `}`. `else` and `do` are
 * the only two that do not, so `else m.set(k, v);` and `do m.clear(); while (c)`
 * were the only statement positions the character set could not reach. This is
 * a CLOSED set, fixed by the grammar rather than a list that grows: what
 * follows either keyword is a *Statement*, whose value is discarded by
 * definition, which is the whole property `atStatementStart` is testing for.
 */
const STATEMENT_KEYWORD_BOUNDARY = new Set(['else', 'do'])

/**
 * Characters that CLOSE a complete primary expression — the ASI half of #7554.
 *
 * `packages/dashboard/src/store/scheduledTaskRequests.ts` is written without
 * semicolons, so the character before a statement is whatever ended the
 * previous expression. When that character closes a complete primary
 * expression AND the reference starts a new LINE, automatic semicolon
 * insertion guarantees a statement boundary: no identifier token can continue
 * `arr[i]`, `'s'`, `` `t` `` or `1`, so the parser must insert the semicolon
 * the source omitted. `]` is the live one —
 *
 *     const entries = [...pending.values()]
 *     pending.clear()
 *
 * — and the rest of the class is here because the rule is a CLASS, not the one
 * character that happens to occur today; picking only `]` would be the
 * hardcoded-list shape in the other direction.
 *
 * WHAT IS EXCLUDED MATTERS AS MUCH AS WHAT IS IN, because every character
 * added here converts reads into writes — the ACCUSE direction. `/` is the
 * sharp one (#7560 F2): it closes a REGEX literal, which is a primary
 * expression, and it is also the division operator, and `atStatementStart`
 * runs over stripped text with no lexer state to tell them apart. Reading it
 * as a regex close would file `const a = b /` ⏎ `m.delete(k)` — one division
 * spanning two lines — as a WRITE of `m`. So `/` is out, and so is every other
 * operator character that could end a continued line (`>` closes a JSX tag and
 * is also a comparison; `+`, `-`, `*`, `%`, `&`, `|`, `^`, `~`, `!`, `?`, `:`,
 * `,`, `.`, `=`, `(`, `[`, `@` are unambiguously continuations). Only
 * characters that can ONLY end a complete primary expression are admitted.
 * The exclusions are pinned as a table, not left implicit: adding `/` to this
 * set moves ZERO references in the tree and passed the whole harness, so
 * nothing but a direct pin would have caught it.
 *
 * An IDENTIFIER character is deliberately NOT in this set even though
 * `const a = b` / `m.clear()` is the same ASI, because accepting it requires
 * knowing that the trailing word is not an operator keyword — `new`, `typeof`,
 * `void`, `delete`, `in`, `of`, `instanceof`, `as`, `await`, `case` — and a
 * hand-maintained keyword list beside a language that keeps adding contextual
 * keywords is exactly the shape docs/false-safety-guards.md catalogues. It was
 * measured before it was rejected: across both targets' 950 classified
 * references, the identifier arm moves ZERO of them, so the list would be
 * unpaid-for risk. Pinned as a residual, rescue-only like every other gap here.
 */
const PRIMARY_EXPRESSION_END = /[\]'"`0-9]/

/**
 * The word ending at `i`, or '' when `i` is not an identifier character or the
 * word is really a property access (`o.else`).
 *
 * The `.` may be separated from the word by whitespace, and a member access is
 * NOT a restricted production, so `o.` ⏎ `else` and `o. else` are both the
 * member `o.else` and neither introduces a statement (#7560 F5). Without the
 * skip the guard only saw a `.` sitting immediately against the word, and both
 * of those classified the following mutation as a WRITE — the ACCUSE
 * direction, so it is fixed rather than pinned as a limit.
 */
function wordEndingAt(text, i) {
  if (i < 0 || !/[\w$]/.test(text[i])) return ''
  let j = i
  while (j >= 0 && /[\w$]/.test(text[j])) j--
  // The `.` lookback gets its OWN index: `j` is the slice start, and moving it
  // over the whitespace would return '\nelse' instead of 'else'.
  let k = j
  while (k >= 0 && /\s/.test(text[k])) k--
  if (k >= 0 && text[k] === '.') return ''
  return text.slice(j + 1, i + 1)
}

/** Is `pos` preceded on its own line by nothing but spaces and tabs? */
function beginsLine(text, pos) {
  let i = pos - 1
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i--
  return i < 0 || text[i] === '\n'
}

/**
 * Does the reference at `index` begin a statement?
 *
 * Scans BACK over whitespace in the full stripped text rather than over a
 * fixed window, because a stripped comment is BLANKED TO SPACES: an inline
 * comment sitting between `n` and its `++` must read the same as `n++;`
 * however long that comment was. An attached prefix
 * `++`/`--` is stepped over, so `++n;` and `n++;` answer alike.
 *
 * Three ways to qualify, in the order the grammar makes them cheap to test:
 * the previous significant character closed the previous statement
 * (`STATEMENT_BOUNDARY`); the previous word is a statement-introducing keyword
 * (`STATEMENT_KEYWORD_BOUNDARY`); or the previous character closed a complete
 * primary expression and this reference starts a new line, which is ASI
 * (`PRIMARY_EXPRESSION_END`). The last two are #7554 — the character set alone
 * lost every in-place write in a semicolon-free file and after a braceless
 * `else`, and #7537 had just routed a SECOND predicate through this gate, so
 * one hardcoded set of five characters was deciding roughly twice as many
 * classifications as when it was written.
 */
export function atStatementStart(text, index) {
  // The leftmost character of the reference INCLUDING an attached prefix
  // operator: `++n` at the start of a line begins that line, and the `++` is
  // what sits in column 0.
  let start = index
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i])) i--
  if (i >= 1 && ((text[i] === '+' && text[i - 1] === '+') || (text[i] === '-' && text[i - 1] === '-'))) {
    start = i - 1
    i -= 2
    while (i >= 0 && /\s/.test(text[i])) i--
  } else if (wordEndingAt(text, i) === 'delete') {
    // `delete` is a prefix operator too, and it is the reason this branch is
    // not just about `++` (#7691). Without it `delete o[k];` reports FALSE —
    // the walk lands on the `e` of the keyword, which is neither a statement
    // boundary nor a primary-expression end — so gating the delete rule on
    // statement position would make its write bucket unreachable rather than
    // narrower. The question the gate actually asks is whether the RESULT is
    // consumed, and for `if (delete o[k])` it is; that is a property of the
    // whole `delete o[k]` expression, so the whole expression is what must be
    // located.
    start = i - 'delete'.length + 1
    i = start - 1
    while (i >= 0 && /\s/.test(text[i])) i--
  }
  if (i < 0 || STATEMENT_BOUNDARY.has(text[i])) return true
  if (STATEMENT_KEYWORD_BOUNDARY.has(wordEndingAt(text, i))) return true
  return PRIMARY_EXPRESSION_END.test(text[i]) && beginsLine(text, start)
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index; i++) if (text[i] === '\n') line++
  return line
}

/**
 * The shared write predicate for one matched reference.
 *
 * `index` is where the reference starts, `end` where it ends, both in the
 * already comment-stripped `text`.
 *
 * Review on #7464 (C1): the lookahead/lookbehind windows are 64 bytes, not 8.
 * Stripping a comment leaves blanks between the reference and its `=`, and an
 * 8-byte window filed such a write as a READ — one rescued write silences a
 * whole write-only field, demonstrated on the real #7421 regression by adding
 * a single inline comment. 64 covers any stripped span this repo produces, and
 * both windows are pinned by tests.
 *
 * The accessor-assignment rule below reads its own, wider window
 * (`ACCESSOR_ASSIGN_WINDOW`) rather than `after`: what separates `o` from its
 * `=` there is an index EXPRESSION, not a stripped comment, so the reason for
 * 64 does not apply to it. That window is pinned on both sides too.
 */
function isWriteAt(text, index, end, { inPlaceMutationIsWrite = false } = {}) {
  const after = text.slice(end, end + 64)
  const before = text.slice(Math.max(0, index - 64), index)
  if (ASSIGN_AHEAD.test(after)) return true
  // DELETE THROUGH AN ACCESSOR (#7691). `delete o[k]` removes a property of the
  // object the binding HOLDS — the same event as `o[k] = v` (#7537),
  // `o[k]++` (#7553) and `++o[k]` (#7558), written a fifth way — so it takes
  // the same flag, the same one-accessor-step invariant and the same
  // statement-position gate they do.
  //
  // It was the LAST rule here classifying an in-place mutation as a write
  // regardless of the flag:
  //
  //                     flag ON     flag OFF
  //   o[k] = v;         WRITE       read
  //   o[k] += 1;        WRITE       read
  //   o[k]++;           WRITE       read
  //   ++o[k];           WRITE       read     (#7558)
  //   delete o[k];      WRITE       WRITE    <- until #7691
  //
  // #7537 adjudicated it as a genuine mutation rather than an oversight, which
  // is true and is not the question: `o[k] = v` is a genuine mutation too, and
  // the flag exists to say whether THIS TARGET counts mutations of the held
  // object as writes of the binding. The interface kind's model is that a
  // context field is a reassignable property, so mutating the container is a
  // READ of the field — under which `delete _ctx.map[k]` calling a field
  // write-only is a false RED, the accuse direction, on a mutation that model
  // deliberately treats as a read.
  //
  // There is no direct-delete case this could be correct about. `delete o` on
  // a bare binding is a strict-mode SyntaxError and every scanned file is an
  // ES module, so this rule only ever fires through an accessor — which is why
  // everything that is NOT a plain accessor step falls through to a read
  // below, rather than to the unconditional write the first version of this
  // branch gave it. That version's reasoning named the bare binding and its
  // code caught `delete o!.f` too (#7699 review).
  if (DELETE_BEHIND.test(before)) {
    // ANYTHING BUT A PLAIN ACCESSOR STEP IS A READ, which is the rule the rest
    // of this file already states: "A PARENTHESISED OR ASSERTED BASE IS A READ"
    // (#7548 F3) — `(o)[k] = v`, `o![k] = v` and `(o as T)[k] = v` are all
    // reads, because the scan starts at the character after the IDENTIFIER and
    // finds `)`, `!` or ` as`. An optional step lands here too: `delete o?.[k]`
    // is legal where `++o?.f` is a SyntaxError, and it is a read for the same
    // reason `o?.field++` is.
    //
    // The first version of this branch returned TRUE here instead, reasoning
    // that `delete o` on a bare binding is a SyntaxError so the arm was
    // unreachable. The arm is not what that reasoning described: `delete o!.f`
    // also fails `ACCESSOR_AHEAD`, so a TS non-null assertion took an
    // unconditional write — past the flag, past the one-accessor-step
    // invariant and past the statement gate, on today's flag-ON config, in the
    // ACCUSE direction and against this file's own documented convention
    // (#7699 review).
    //
    // Falling through to a read costs nothing the reasoning wanted: `delete o`
    // still cannot occur in a module, and an unreachable shape answering
    // rescue-direction is what this file prefers everywhere else.
    if (ACCESSOR_AHEAD.test(after)) {
      // The WIDE window, like `o[k] = v` and `o[k]++` — not the 64-byte one
      // #7558's prefix path handed this predicate. An index expression is
      // arbitrary source, which is the reason `ACCESSOR_ASSIGN_WINDOW` exists,
      // and it applies verbatim here: with 64, `accessorStepEnd` hits an
      // unbalanced `[` on any key longer than ~62 characters and returns -1, so
      // `delete o[<long key>]` read as a READ while `o[<long key>] = v` and
      // `o[<long key>]++` were WRITEs (#7699 review).
      //
      // The PRESENCE test above can stay on the 64-byte slice: an accessor
      // either starts immediately or does not start at all.
      return mutatesAtFirstAccessorStep(text.slice(end, end + ACCESSOR_ASSIGN_WINDOW)) &&
        inPlaceMutationIsWrite && atStatementStart(text, index)
    }
    // A continuation the scan CANNOT READ — a non-null assertion, an optional
    // step, a parenthesised base, an `as` cast, a call, a tagged template. READ,
    // which is the rule the header already states for `o![k] = v`, `(o)[k] = v`
    // and `(o as T)[k] = v`: the scan starts at the character after the
    // IDENTIFIER and finds `)`, `!` or ` as`, so it cannot see the base at all
    // (#7548 F3, rescue-only).
    // A `)` counts only when an accessor follows it — that is the
    // parenthesised-base shape `delete (o)[k]`. A bare `)` is the close of an
    // ENCLOSING paren, as in `if (delete _ctx.n)`, where the field really is
    // deleted; treating that as unreadable made a direct delete a read while
    // `if ((_ctx.n = v))` stayed a write, which is the inconsistency this arm
    // exists to remove.
    if (/^\s*(?:\?\.|as\b|\)\s*[.[]|[!`(])/.test(after)) return false
    // Nothing continues the expression, so this deletes the REFERENCE ITSELF.
    //
    // That case exists, and the first version of this branch denied it. Its
    // comment said "there is no direct-delete case this could be correct
    // about", which is true of a BARE BINDING — `delete o` is a strict-mode
    // SyntaxError — and false of the interface kind, whose reference is
    // `receiver.field`: `delete _ctx.field` removes the field and is pinned as
    // a write 600 lines above. Deleting a field is a direct write exactly as
    // `_ctx.field = v` is, so it is unconditional for the same reason
    // `ASSIGN_AHEAD` is — no flag, no statement gate (#7699 review).
    return true
  }
  // An increment is a write ONLY at statement position. `n++;` and
  // `for (;; n++)` qualify; `return n++` and `String(++n)` do not and are
  // therefore reads as well, so they must not be filed as writes. Both live
  // shapes are in the dashboard store today — the rule was written against
  // them, not imagined (#7467). Note this is NARROWER than "the value is
  // discarded": `void n++` and `c && n++` discard it and still classify as
  // reads. Rescue-only, and pinned as such (#7530 F2).
  if (INCDEC_AHEAD.test(after) || INCDEC_BEHIND.test(before)) {
    // PREFIX INCREMENT THROUGH AN ACCESSOR (#7558). `++o[k]` and `++o.f`
    // mutate what the binding HOLDS, not the binding — the same event as
    // `o[k] = v` (#7537) and `o[k]++` (#7553), written a fourth way. Reaching
    // here through `INCDEC_BEHIND`, which is tested before either in-place
    // rule and consults neither the flag nor the accessor scan, made it the
    // one spelling that did not obey `inPlaceMutationIsWrite`:
    //
    //                     flag ON     flag OFF
    //   o[k] = v;         WRITE       read
    //   o[k] += 1;        WRITE       read
    //   o[k]++;           WRITE       read
    //   ++o[k];           WRITE       WRITE   <- and `++o.f` with it
    //
    // Every other gap in WHAT IT CANNOT SEE is rescue-only: an unseen write is
    // filed as a read, which can only lift a binding OUT of the failure
    // bucket. This one ran the other way — a context field whose only other
    // reference was `++_ctx.f[k]` would be called write-only and FAIL, on a
    // mutation the interface target deliberately treats as a read. It is the
    // single ACCUSE-direction gap, which is why it is worth a branch here
    // rather than a row in the list of known limits.
    //
    // `++o` itself is untouched: no accessor follows, so it stays a direct
    // mutation of the binding and a write on both targets.
    if (INCDEC_BEHIND.test(before)) {
      // An optional chain is not a mutation target at all, so this is neither
      // a rebind nor an in-place mutation — it is a read, agreeing with
      // `o?.field++` rather than falling through to the bare-binding answer.
      if (OPTIONAL_CHAIN_AHEAD.test(after)) return false
      if (ACCESSOR_AHEAD.test(after)) {
        // An accessor follows, so this is not a rebind of the binding. Whether
        // it is a mutation OF the binding depends on the step being the last
        // one — `++o.a.b` reaches past it and only READS `o`.
        // The WIDE window, like every other accessor predicate: an index
        // expression is arbitrary source, and on the 64-byte `after` slice
        // `accessorStepEnd` hit an unbalanced `[` past ~62 characters, making
        // `++o[<long key>]` a READ beside its three WRITE siblings (#7701).
        return mutatesAtFirstAccessorStep(text.slice(end, end + ACCESSOR_ASSIGN_WINDOW)) &&
          inPlaceMutationIsWrite && atStatementStart(text, index)
      }
    }
    return atStatementStart(text, index)
  }
  if (inPlaceMutationIsWrite && MUTATOR_AHEAD.test(after)) return atStatementStart(text, index)
  // INDEX / PROPERTY ASSIGNMENT (#7537). `o[k] = v;` and `o.field = v;` store
  // into the object the binding holds — the second in-place mutation shape, and
  // the ONLY one a `const` bound to a plain object or `Record` has. Without it
  // such a binding had zero writes by construction and could never reach the
  // failure bucket, however dead it became: `gitOneshotTimers` reported 6r/0w
  // with four of its six references being `gitOneshotTimers[key] = …`, and
  // deleting both of its genuine readers left the lint green (proved on the
  // real file). Statement position is the same gate the mutator rule uses, so
  // `const x = (o[k] = v)` and `if ((o[k] = v))` stay reads.
  // POSTFIX INCREMENT THROUGH AN ACCESSOR (#7553) rides the same window, the
  // same flag and the same statement-position gate, because it is the same
  // mutation written a third way. Before it, `o[k] = v` and `o[k] += 1` and
  // `++o[k]` were writes while `o[k]++` was a read — three spellings, two
  // classifications, and a `const counts: Record<string, number> = {}` mutated
  // only by `counts[k]++` was still unfailable by construction.
  const accessorWindow = text.slice(end, end + ACCESSOR_ASSIGN_WINDOW)
  if (
    inPlaceMutationIsWrite &&
    (assignsThroughAccessor(accessorWindow) || incrementsThroughAccessor(accessorWindow))
  ) {
    return atStatementStart(text, index)
  }
  return false
}

/**
 * Classify every `<receiver>.<field>` in one ALREADY comment-stripped source.
 * Returns `{ reads, writes }`, each an array of 1-based line numbers.
 */
export function classifyReferences(strippedText, field, receivers, { inPlaceMutationIsWrite = false } = {}) {
  const recv = receivers.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  // Newline-tolerant on BOTH separators: `_ctx\n  .field` and `_ctx?.\n field`
  // are the same reference as `_ctx.field`. Never match line by line.
  const re = new RegExp(`(?<![\\w$.])(?:${recv})\\s*\\??\\s*\\.\\s*${field}(?![\\w$])`, 'g')
  const reads = []
  const writes = []
  let m
  while ((m = re.exec(strippedText)) !== null) {
    const end = m.index + m[0].length
    const isWrite = isWriteAt(strippedText, m.index, end, { inPlaceMutationIsWrite })
    ;(isWrite ? writes : reads).push(lineOf(strippedText, m.index))
  }
  return { reads, writes }
}

/**
 * Classify every BARE-IDENTIFIER reference to a module-level binding in one
 * ALREADY comment-stripped source. Returns `{ reads, writes }` of 1-based line
 * numbers.
 *
 * `skipIndex` is the offset of the binding's own DECLARATION, which is neither
 * a read nor a write — the same treatment the interface kind gives an
 * `interface` member. Counting it as a write would push "declared and never
 * mentioned again" into the failure bucket, where the interface kind puts a
 * never-referenced field into the WARNING bucket; and `noUnusedLocals` already
 * covers a genuinely unused private binding.
 *
 * The `(?<![\w$.])` lookbehind keeps `obj.name` from matching, so a property
 * that happens to share a binding's name is not a reference to it.
 */
export function classifyBindingReferences(strippedText, name, { skipIndex = -1, inPlaceMutationIsWrite = false, foreignFile = false } = {}) {
  const re = new RegExp(`(?<![\\w$.])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`, 'g')
  const reads = []
  const writes = []
  // A local that shares the binding's name (#7700). Computed lazily: most files
  // never mention the name, and the scan is a full pass.
  let shadow = null
  let m
  while ((m = re.exec(strippedText)) !== null) {
    if (m.index === skipIndex) continue
    shadow ??= shadowScan(strippedText, name, { fileScope: foreignFile })
    // The DECLARING token of a local — `(seen: number)`, `catch (seen)`,
    // `let seen` — is not a reference to the module binding at all.
    if (shadow.binders.has(m.index)) continue
    const end = m.index + m[0].length
    const isWrite = isWriteAt(strippedText, m.index, end, { inPlaceMutationIsWrite })
    // A WRITE the scan places inside a shadowing declaration's scope is the
    // local's, not the binding's. Only writes are dropped: a shadowed READ stays
    // a read, which can only rescue.
    if (isWrite && shadow.ranges.some(([from, to]) => m.index >= from && m.index < to)) continue
    ;(isWrite ? writes : reads).push(lineOf(strippedText, m.index))
  }
  return { reads, writes }
}

// ---------------------------------------------------------------------------
// Module-level binding extraction
// ---------------------------------------------------------------------------

/**
 * Blank out `import ... from '...'`, bare `import '...'` and `export { ... }`
 * clauses, preserving offsets and line breaks.
 *
 * Only the module-bindings kind needs this, and it needs it for one reason: a
 * bare-identifier classifier counts `export { reconnectAttempt }` and
 * `import { reconnectAttempt } from './message-handler'` as READS, so a single
 * re-export line would rescue a genuinely write-only exported binding without
 * anything consuming it. `export const` / `export let` DECLARATIONS are not
 * touched — the regex requires a `{` immediately after `export`.
 */
export function blankModuleClauses(text) {
  const out = text.split('')
  const blank = (from, to) => {
    for (let i = from; i < to && i < out.length; i++) {
      if (out[i] !== '\n') out[i] = ' '
    }
  }
  const patterns = [
    /\bimport\s+(?:type\s+)?[^;]*?\bfrom\s*['"][^'"\n]*['"]/g,
    /\bimport\s*['"][^'"\n]*['"]/g,
    /\bexport\s+(?:type\s+)?\{[^}]*\}(?:\s*from\s*['"][^'"\n]*['"])?/g,
  ]
  for (const re of patterns) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) blank(m.index, m.index + m[0].length)
  }
  return out.join('')
}

/**
 * Is this declaration's initializer a CONSTANT rather than state?
 *
 * The roster is module-level STATE. A `const` bound to a literal, to a plain
 * reference (`const HEARTBEAT_INTERVAL_MS = SC_HEARTBEAT_INTERVAL_MS`) or to a
 * function is not state, and including such a binding buys nothing but a
 * standing warning on every green run — which is how a warning bucket stops
 * being read at all (#7523). `let` is always state: it exists to be reassigned.
 *
 * ASKED ONLY OF A SINGLE-NAME DECLARATOR, since #7688. The caller skips this
 * for a destructuring declarator, because what follows a pattern's `=` is the
 * SOURCE being destructured rather than the declarator's value — so the
 * question this function answers is not the one that declarator poses.
 *
 * DECIDED in #7698: the exclusion is split by shape. A BARE identifier alias
 * stays excluded (every measured instance, four of five in packages/dashboard/
 * src/store/, is an import-sourced interval constant, and the noise argument
 * below applies in full). A DOTTED path is admitted unless its final segment
 * is SCREAMING_CASE, because `other.path` can resolve to a mutable container
 * (`const pendingDeltas = deltaFlusher.pendingDeltas`, a Map mutated in place)
 * and nothing else judges it. Narrower than "admit every dotted path" so a
 * constant such as `Enum.VALUE` stays quiet; the cost is that a naming
 * convention is a weak guard, and a lower-case dotted CONSTANT will now show up
 * (as a roster entry judged on its reads, not as a failure unless it is
 * written and never read). The other direction is a hole, not noise: a mutable
 * container whose final segment is upper case (`const Q = store.QUEUE`,
 * `const M = a.b.MAP`) stays excluded and hidden. None exists in today's
 * dashboard or app tree.
 *
 * The NOISE argument above is the whole justification, and it is worth saying
 * what it is NOT. An earlier draft of this paragraph added "and excluding it
 * loses nothing, because the source is in the roster and gets judged there".
 * That is false — measured, see the `isPattern` note at the call site — and
 * both forms lose their coverage outright. What separates them is the hit
 * rate, not a rescue.
 */
function isConstantInitializer(init) {
  const t = init.trimStart()
  if (t === '') return false
  if (/^(?:-?\s*\d|0[xXbBoO]|'|"|`|\/|true\b|false\b|null\b|undefined\b)/.test(t)) return true
  if (/^(?:async\s+)?function\b/.test(t)) return true
  if (/^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=>/.test(t)) return true
  // A bare identifier or dotted path that ends the declaration is a CANDIDATE
  // alias; which candidates count as new state is decided below (#7698). A `(`
  // or `<` after it means a CALL, which is state. The match is anchored to the
  // START of the initializer (no `m` flag, which let `^` match a later line of
  // `f(\nbar\n)` and hide a call) and ends at `;`, a newline or the end.
  const alias = /^([A-Za-z_$][\w$]*)((?:\s*\??\s*\.\s*[A-Za-z_$][\w$]*)*)[^\S\n]*(?:;|\r?\n|$)/.exec(t)
  if (alias) {
    // A BARE identifier is another name for a binding or import: excluded.
    if (alias[2] === '') return true
    // A DOTTED path binds a PROPERTY, and a property can be a live container
    // (`const pendingDeltas = deltaFlusher.pendingDeltas`, #7698). Excluded
    // only when the final segment is SCREAMING_CASE, a constant by convention
    // (`const A = Enum.VALUE`). A computed segment (`o['k']`) never matches
    // the path grammar above, so it is admitted without any help from here.
    const last = alias[2].split(/\??\s*\./).pop().trim()
    return /^[A-Z][A-Z0-9_]*$/.test(last)
  }
  return false
}

/**
 * Module-level `let`/`const` STATE declared in one ALREADY comment-stripped,
 * clause-blanked source.
 *
 * Returns entries of TWO shapes, and a caller must branch on which:
 *   - `{ name, index, exported, keyword }` — a binding. `index` is the offset
 *     of the declared NAME, so the classifier can skip the declaration itself.
 *   - `{ name: null, unparsed, index, exported, keyword }` — a declarator this
 *     could not read, reported instead of dropped. `analyzeModuleBindings`
 *     collects these and emits a `::warning::` per declarator.
 *
 * Only brace-depth 0 counts: a `let` inside a function is a local, and
 * TypeScript's own `noUnusedLocals` already covers it.
 *
 * SEEN since #7533, having been listed here as NOT SEEN before it: every
 * declarator of `let a = 1, b = 2`, and every binding of a ONE-LEVEL
 * destructuring declaration (`const { a, b } = o`) in its renamed, defaulted
 * and rest forms.
 *
 * That sentence was WRITTEN in #7533 and was not TRUE until #7688: when `o` was
 * a bare identifier or a dotted path, the alias rule at the bottom of this
 * function read it as the declarator's value and suppressed every name in the
 * pattern, so `const { a, b } = o` — the exact spelling above — yielded
 * nothing. Only `const { a, b } = f()` worked, because a CALL escapes that
 * rule, and every destructuring fixture #7533 shipped used one. A docblock
 * describing a stronger check than the code performs is a catalogued defect in
 * this repo (docs/false-safety-guards.md), and this is the second time it has
 * landed on THIS docblock. A NESTED pattern is not read — it is reported through the
 * second shape above, which is why "including nested" was wrong here until
 * Copilot caught it on #7687, in a paragraph written to fix a different
 * overclaim in this same docblock. `declaratorNames` below does the reading;
 * this function only finds the declaration LIST and hands each declarator to
 * it.
 *
 * NOT SEEN, deliberately stated rather than implied:
 *   - `declare`/ambient declarations are treated like any other;
 *   - a declarator shape `declaratorNames` cannot read contributes no name —
 *     it is REPORTED through `unparsed` rather than dropped (see there), and
 *     since #7689 it is FATAL rather than a warning. The count is what decided
 *     it — the count ON THE SHIPPED TARGETS, which is the one that governs:
 *     both contain ZERO unreadable declarators. (Three remain elsewhere under
 *     `packages/`, all generated `.d.ts` in `packages/protocol/dist/`, outside
 *     either target's declDirs.) So #7533's
 *     argument for warning — that the previous extractor did not read these
 *     either, so failing would red the build over a shape it did not introduce
 *     — has nothing left to grandfather. What it closes is PARTIAL EROSION: a
 *     roster of exactly zero already raises CannotCheckError, but that is one
 *     direction only, and misses a refactor that pushes most of the roster into
 *     this bucket and leaves the run green over what remains;
 *   - a declaration whose GENERIC wraps across lines. `genericEnd` bails on a
 *     newline, exactly as the regex it replaced did. The outcome is safe but
 *     not obvious, so it is pinned: the declaration-end scan stops at that same
 *     newline, so the list TRUNCATES to its first declarator rather than
 *     mis-splitting, and no fabricated fragment is produced (#7688);
 *   - a `const` whose initializer is a single-name BARE alias, or a dotted path
 *     ending in a SCREAMING_CASE constant. That is `isConstantInitializer`'s
 *     deliberate noise trade, and it is a real coverage hole rather than a
 *     neutral one — see the `isPattern` note at the call site for the
 *     measurement. A dotted alias with any other final segment has been IN the
 *     roster since #7698.
 * Each of those is missing COVERAGE, never a false green on a binding that is
 * in the roster.
 */
/**
 * The identifiers a declarator BINDS, and the shapes this does not understand.
 *
 * `let a = 1, b = 2` bound only `a` and `const { a, b } = f()` bound nothing at
 * all until #7533 — not false greens on anything in the roster, but missing
 * COVERAGE, and coverage that disappears by DECLARATION FORM is the same defect
 * as a hardcoded roster beside a growing set, one level down: writing
 * `let pendingA = null, pendingB = null` would quietly halve what the lint sees
 * and nothing would go red.
 *
 * A parser introduces the hazard it is meant to close, so this REPORTS what it
 * could not read rather than dropping it. A declarator that yields no name is
 * returned in `unparsed`, and `analyzeModuleBindings` emits a `::warning::`
 * naming it and carries on — it does not fail the build, and the doc said it
 * did until Copilot caught the mismatch on #7687.
 *
 * Not fatal for a measured reason: the previous extractor did not read those
 * declarations either — it emitted entries literally named `const` for them —
 * so failing here would red the build over a shape this change did not
 * introduce. The gap is the same either way; what changed is that it is now
 * NAMED instead of silent, which is the whole point.
 *
 * One level deep, deliberately. `const { a: { b } } = f()` reports the nested
 * pattern as unparsed rather than guessing, because a wrong name in the roster
 * is worse than a named refusal: the classifier would judge a binding that does
 * not exist.
 *
 * @param {string} text One declarator, e.g. `a = 1` or `{ a, b: c } = f()`.
 * @returns {{names: string[], unparsed: string[]}}
 */
export function declaratorNames(text) {
  const d = text.trim()
  if (d === '') return { names: [], unparsed: [] }

  if (!/^[{[]/.test(d)) {
    const m = /^([A-Za-z_$][\w$]*)/.exec(d)
    if (!m) return { names: [], unparsed: [d] }
    // A reserved word is never a binding name; seeing one means the split
    // landed somewhere it should not have. Main's roster carried two entries
    // literally named `const` from exactly this — noise that gets CLASSIFIED,
    // so it can produce a confusing verdict about a binding that does not
    // exist. Reported rather than accepted (#7533).
    return RESERVED_WORDS.has(m[1]) ? { names: [], unparsed: [d] } : { names: [m[1]], unparsed: [] }
  }

  // A binding pattern. Take its balanced span, then read the bound names out of
  // it: `{ a }` -> a, `{ a: b }` -> b (the RENAME binds, not the key),
  // `{ a = 1 }` -> a, `[x, y]` -> x/y, `...rest` -> rest.
  const close = matchingBracket(d)
  if (close === -1) return { names: [], unparsed: [d] }
  // A lexical destructuring declarator MUST have an initializer — `const { a }`
  // with no `=` is a SyntaxError — so a pattern whose balanced span is not
  // followed by one was FABRICATED by the splitter and is not a declarator at
  // all. Refuse it by name rather than reading bindings out of it.
  //
  // This is defence in depth behind `genericEnd`, and it is the layer that
  // matters once the alias rule stops masking (#7688): the rule used to drop
  // these fragments for `const` as a side effect of their having no `=`, which
  // is the same test written by accident in the wrong place. A residual
  // mis-split — a generic wrapped across lines, a shape the scan still cannot
  // read — would otherwise inject a phantom `const` binding, and two phantoms
  // that both look EXPORTED abort the whole target with CannotCheckError.
  //
  // `=>` and `==` are excluded: neither is an initializer.
  // The annotation is part of the shape: `const { a }: Ctx = x` puts a TYPE
  // between the closing bracket and the `=`. Requiring the `=` immediately was
  // a REGRESSION found in review — main read `let { readMe, writeOnly }: Ctx =
  // ctx` correctly and that version refused it, which is coverage loss, the
  // unsafe direction.
  if (!/^\s*(?::[^=]*)?=(?![=>])/.test(d.slice(close + 1))) return { names: [], unparsed: [d] }
  const inner = d.slice(1, close)
  const names = []
  const unparsed = []
  for (const rawPart of splitTopLevel(inner, ',')) {
    const part = rawPart.trim().replace(/^\.\.\./, '')
    if (part === '') continue
    if (/^[{[]/.test(part)) { unparsed.push(part); continue }
    // `key: bound` binds the RIGHT side; `bound = default` binds the left.
    //
    // The rename colon can only appear BEFORE the default, so look for it
    // there and NOWHERE else. A default value carries colons of its own — a
    // ternary is the ordinary case — and splitting the whole part reads
    // `{ a = cond ? 1 : 2 }` as renaming `a = cond ? 1` to `2`, which fails
    // the identifier test and loses `a` to `unparsed`. Reported, not silent,
    // but still coverage this claims to have (#7687 review).
    const beforeDefault = splitTopLevel(part, '=')[0]
    const renamed = splitTopLevel(beforeDefault, ':')
    const target = (renamed.length > 1 ? renamed.slice(1).join(':') : beforeDefault).trim()
    if (/^[{[]/.test(target)) { unparsed.push(part); continue }
    const m = /^([A-Za-z_$][\w$]*)/.exec(target)
    if (m && !RESERVED_WORDS.has(m[1])) names.push(m[1])
    else unparsed.push(part)
  }
  return { names, unparsed }
}

/** Words that can never be a binding name — a declarator yielding one of these
 *  is a parse artifact, not a discovery. */
const RESERVED_WORDS = new Set([
  'const', 'let', 'var', 'function', 'class', 'return', 'await', 'new', 'typeof',
  'export', 'import', 'default', 'if', 'else', 'for', 'while', 'do', 'switch',
  'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally', 'yield',
  'delete', 'void', 'in', 'instanceof', 'this', 'super', 'null', 'true', 'false',
])
// NOT here, and each for a reason a future reader will want to re-litigate:
//   - `of` was, wrongly (#7687 review). It is only CONTEXTUALLY a keyword, in
//     `for (x of y)`; `let of = 1` is legal in a module, so listing it refused
//     a real binding. Nothing in the shipped targets declares it, so the cost
//     was zero — but a refusal this list cannot justify is the same defect as
//     a name it cannot justify accepting.
//   - `await` IS here and must stay. It is legal in a plain function, so the
//     obvious probe (`new Function('let await = 1')`) says it is fine and is
//     WRONG: the targets are ES modules, where `await` is reserved. Checked
//     with `node --check` on an actual `.mjs`, which is the only probe that
//     reproduces the scanned context.

/** The index of the bracket closing the one at position 0, or -1.
 *
 *  Steps over string and template literals, like every other bracket walker in
 *  this file. It was the one that did not, and the gap was reachable: a default
 *  value inside a pattern can hold a brace, so `let { readMe = '}', writeOnly }
 *  = ctx` closed on the `}` INSIDE the quotes. Main got partial coverage from
 *  that (`readMe`); once a mis-closed span no longer lands on an `=`, the
 *  initializer check below refuses the whole declarator and the coverage goes
 *  to zero (#7688 review). */
function matchingBracket(s) {
  const open = s[0]
  const shut = open === '{' ? '}' : ']'
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '"' || c === "'" || c === '`') { i = literalEnd(s, i) - 1; continue }
    if (c === open) depth++
    else if (c === shut) { depth--; if (depth === 0) return i }
  }
  return -1
}

/** The end of the string, template or regex literal starting at `i`, or `i`
 *  if none starts there.
 *
 *  `stripComments` deliberately leaves literal CONTENT byte-identical, so every
 *  scanner below has to step OVER a literal rather than count its characters.
 *  Skipping this is not theoretical: the comma inside `/a,b/` was split on and
 *  the remainder `b/` accepted as a binding named `b`; `` `${x},${y}` `` yielded
 *  one named `$`. A roster entry gets CLASSIFIED, so an invented name can fail
 *  the build over state that does not exist (#7687 review). */
function literalEnd(s, i) {
  const c = s[i]
  if (c === '"' || c === "'" || c === '`') {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === '\\') { j++; continue }
      if (s[j] === c) return j + 1
      // A quoted string cannot span a newline; a template can.
      if (c !== '`' && s[j] === '\n') return j
    }
    return s.length
  }
  if (c !== '/') return i
  // `/` divides unless what precedes it can only be followed by a value.
  const prev = (s.slice(0, i).match(/\S$/) ?? [''])[0]
  if (prev && !'=([,:;!&|?+-*%~^<>{}'.includes(prev)) return i
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue }
    if (s[j] === '[') { while (j < s.length && s[j] !== ']') { if (s[j] === '\\') j++; j++ } continue }
    if (s[j] === '/') return j + 1
    if (s[j] === '\n') return i
  }
  return i
}

/**
 * Does a type-argument list start at `i`, and where does it end? Returns the
 * index just past its closing `>`, or -1.
 *
 * NOT A REGEX, and that is the whole point. This was
 * `/^<[^;\n]*?>/.test(s.slice(i))`, which rejected any `<...>` containing a
 * `;` — but a TypeScript inline object type carries its own. So for this real
 * line (packages/dashboard/src/store/message-handler.ts:1240)
 *
 *   const _deltaServerTs = new Map<string, { serverTs: number; recvAt: number }>();
 *
 * the `<` was not recognised, the comma INSIDE the generic split the declarator
 * list, and the fragment `{ serverTs: number; recvAt: number }>()` reached
 * `declaratorNames`. Measured on main, all three directions:
 *
 *   let _a = new Map<string, { x: number; y: number }>();          -> [_a, number]
 *   const f = <T, U = { a: number; b: string }>(x: T) => x, z = c(); -> [f, U, z]
 *   const m: Record<string, { a: number; b: number }> = {}, z = c(); -> [number, z]
 *
 * The first two ACCUSE (a phantom gets classified, and can fail the build over
 * state that does not exist — the reason RESERVED_WORDS exists). The third is
 * worse and is the false-GREEN direction: the real binding `m` is not merely
 * joined by a phantom, it is REPLACED by one, so a write-only `m` is never
 * judged at all.
 *
 * The obvious repair — admitting a braced span in the character class — is a
 * NARROWING wearing a widening's clothes, and it was written here before being
 * measured: `\{[^{}]*\}` admits exactly ONE brace level, so
 * `Record<string, { a: { b: 1 } }>` stopped matching, and a shape main handled
 * CORRECTLY started losing its binding. Trading a phantom for a missing name
 * one level down is this repo's signature defect (docs/false-safety-guards.md),
 * and adding a second brace level to the regex is the same trade at a third.
 * Brace nesting is not a regular property; a scanner is the honest shape.
 *
 * The rule, stated so it can be checked against the code — SIX clauses, each
 * with a test that fails when you delete it (`genericEndCases` /
 * `genericEndCallCases` in the suite; all six mutations die):
 *
 *   1. A string or template literal is stepped over FOR BRACE COUNTING ONLY,
 *      so the `{` in `Map<'{', number>` is not counted. Its content still
 *      participates in the `;`/newline bound — skipping it wholesale let
 *      `let a = b < ';', c = d > e` read as a generic and silently swallow `c`.
 *   2. `{`/`}` nest, and a `;` is disqualifying ONLY at brace depth 0. That is
 *      the one behaviour this changes, and it is exactly `a < b; c > d`, which
 *      must stay a comparison.
 *   3. A `}` at brace depth 0 disqualifies: the scan has left the expression.
 *      Letting the counter go NEGATIVE instead lets a later `{` bring it back
 *      to 0, where a `>` then manufactures a generic out of a stray brace.
 *   4. A `>` at brace depth 0 closes it, matching the old regex's LAZY match:
 *      `<Map<string, number>>` closed at the inner `>` before and still does,
 *      because the caller counts `<` and `>` itself.
 *   5. EXCEPT in `requireCall` mode, which keeps scanning past a `>` that is
 *      not followed by `(`. The old regex was lazy, so the engine BACKTRACKED
 *      to satisfy `>\s*\(`; a first-match scan does not, and losing that put
 *      the type parameter of `<T extends Array<string>, U>(…)` into the roster
 *      as a binding.
 *   6. A NEWLINE is disqualifying at any depth, exactly as `[^;\n]` made it. A
 *      generic wrapped across lines was not recognised before and still is not;
 *      it is bounded rather than fixed here, which is also what keeps this scan
 *      O(line) per `<`.
 *
 * Index-based on purpose: the regex form ran `s.slice(i)` at every `<`, which
 * allocated a copy of the remaining file each time.
 */
export function genericEnd(s, i, { requireCall = false } = {}) {
  let brace = 0
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j]
    // Quotes only. A regex literal cannot appear in a type, and `literalEnd`'s
    // `/` branch scans BACKWARDS over the whole file to decide division-vs-regex
    // — the documented O(n^2) hazard in this function's neighbourhood.
    if (c === '"' || c === "'" || c === '`') {
      const e = literalEnd(s, j)
      // The literal is stepped over for BRACE COUNTING only. Its content still
      // participates in the `;`/newline bound, exactly as `[^;\n]` made it —
      // skipping it wholesale was a REGRESSION found in review: on
      // `let a = b < ';', c = d > e` the `;` inside the quotes stopped
      // disqualifying the `<`, so `angle` opened on a comparison and swallowed
      // the comma. Main yields `a,c`; that version yielded `a`, silently, with
      // no `unparsed` entry — the purest false-green direction of the three.
      const span = s.slice(j, e)
      if (span.includes(';') || span.includes('\n')) return -1
      j = e - 1
      continue
    }
    if (c === '\n') return -1
    if (c === '{') brace++
    else if (c === '}') { if (brace === 0) return -1; brace-- }
    else if (brace === 0) {
      if (c === '>') {
        if (!requireCall) return j + 1
        // The regex this replaced was LAZY, so the engine BACKTRACKED: it
        // needed a `>` followed by `(`, and kept trying later ones. Returning
        // the FIRST `>` loses that, and losing it is not cosmetic —
        // `const f = <T extends Array<string>, U>(x: T) => x` closes at
        // `Array<string>`'s `>`, fails the `(` test, and the comma inside the
        // type-parameter list splits the declarator: main yields `f`, the
        // first version of this scan yielded `f, U`. A phantom named after a
        // TYPE PARAMETER is the exact bug this whole change removes, put back
        // one layer down — and `export const f = ...` makes it `exported`, so
        // two such files abort the target with CannotCheckError.
        let k = j + 1
        while (k < s.length && /\s/.test(s[k])) k++
        if (s[k] === '(') return j + 1
        continue
      }
      if (c === ';') return -1
    }
  }
  return -1
}

/** Split on `sep` at bracket depth 0, ignoring separators inside nesting. */
function splitTopLevel(s, sep) {
  return splitTopLevelWithOffsets(s, sep).map(p => p.text)
}

/** The same split, keeping each piece's offset in `s` — callers need it to
 *  report a binding's position in the ORIGINAL source, not within its own
 *  declarator (#7533: `let a = 1, b = 2` put `b` at the offset of `a`). */
function splitTopLevelWithOffsets(s, sep) {
  const out = []
  let depth = 0
  // TypeScript generics are nesting too, and forgetting that was a real
  // regression, not a hypothetical: `const counts: Record<string, number> = {}`
  // split at the comma INSIDE the annotation and yielded `number` as the
  // binding, dropping `counts` entirely — the harness case for #7537 caught it.
  //
  // `<` opens only after an identifier or a closing `>` (a generic argument
  // list); `>` closes only when one is open and it is not the tail of `=>`.
  // That keeps comparisons and arrow functions from unbalancing the counter.
  let angle = 0
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const lit = literalEnd(s, i)
    if (lit > i) { i = lit - 1; continue }
    const c = s[i]
    if ('{[('.includes(c)) depth++
    else if ('}])'.includes(c)) depth--
    // A `<` opens a type-argument list only if one actually CLOSES: `a = b < c`
    // has an identifier before it exactly like `Record<string, number>` does,
    // so the character before cannot decide this on its own. Requiring the `>`
    // is what separates them — and it is why fixing `prev` (which used to
    // return '' whenever a space preceded the `<`, silently exempting every
    // spaced comparison) did not break `let a = b < c, d = 2`.
    //
    // After `=` the shape must be a generic ARROW's parameter list,
    // `const f = <T, U = T>(x: T) => x` — `<...>` immediately before a `(`.
    // Missing it split on the comma inside `<T, U>` and put the type parameter
    // `U` in the roster as a binding (#7687 review).
    else if (c === '<' && genericEnd(s, i) !== -1 && (() => {
      // Computed HERE, not per character: this walks backwards over `s`, so
      // hoisting it out of the `<` branch made the whole split O(n^2) and
      // wedged the harness at >120s (it runs in ~1s).
      //
      // The last non-space character, which is NOT what `/\S$/` finds — that
      // anchors at the very end, so any space before the operator yields ''.
      // `Record<string, number>` has none and worked; `= <T, U = T>(` has one,
      // and the generic arrow went unrecognised because of it.
      const prev = (s.slice(0, i).match(/(\S)\s*$/) ?? ['', ''])[1]
      if (/[\w$>]/.test(prev)) return true
      // After `=` the shape must be a generic ARROW's parameter list — `<...>`
      // immediately before a `(` — which is a NARROWER question, so it needs
      // its own scan rather than the filter's answer.
      //
      // ON THE ORDER, because it reads like a redundant call and is not (#7697
      // review). The plain scan above is a CHEAP FORWARD filter that runs
      // before `prev`, which is a BACKWARD scan over everything before `i`.
      // Inverting them to save this call would run that backward scan at every
      // `<` in the file — the O(n^2) shape recorded above, which once wedged
      // the harness at >120s. Only this branch scans twice, and a plain scan
      // succeeding is a precondition for this one, so the filter is never
      // wasted. Measured over 948 real .ts/.tsx files: 1,166 plain scans and
      // ZERO requireCall scans — the double path does not occur in this tree
      // at all, and caching could not help it if it did, because the two calls
      // answer different questions.
      return prev === '=' && genericEnd(s, i, { requireCall: true }) !== -1
    })()) angle++
    else if (c === '>' && angle > 0 && s[i - 1] !== '=') angle--
    else if (depth === 0 && angle === 0 && c === sep) {
      out.push({ text: s.slice(start, i), offset: start })
      start = i + 1
    }
  }
  out.push({ text: s.slice(start), offset: start })
  return out
}

/** Where `name` appears in `text` as a whole identifier, or 0. A bare
 *  `indexOf` finds `b` inside `ba` — wrong binding, wrong offset. */
function identifierOffset(text, name) {
  const m = new RegExp(`(^|[^\\w$])(${name.replace(/[$]/g, '\\$')})(?![\\w$])`).exec(text)
  return m ? m.index + m[1].length : 0
}

/** Last characters that cannot end a statement, so a newline after one is a
 *  WRAP. `,` and `=` are handled by the caller's original rule; these are the
 *  rest (#7703): `:` opens a multi-line annotation or a ternary arm, `|` / `&`
 *  are a leading-or-trailing union/intersection, `?` a ternary, `.` a chain,
 *  `<` an open type-argument list. `+`/`-` are deliberately absent — `b++`
 *  ends a statement and widening to them duplicates a declarator (see the
 *  continuation note in the scan below). */
const WRAP_LAST = new Set([':', '|', '&', '?', '.', '<'])

/** Does the text after the newline at `k` continue the declaration? A statement
 *  cannot BEGIN with any of these, so a line that does is the tail of the
 *  previous one: a ternary arm, a chain, the `>` closing a wrapped generic, a
 *  union member, a binary operator, `= init` on its own line, comma-first
 *  style, or a keyword operator. Not covered, by design: a line beginning with
 *  `(`, `[` or a backtick, which JS also continues across but which is also how
 *  a new statement can legitimately start in a semicolon-free file. */
const WRAP_NEXT = /[?:|&.>=,*%^]|\+(?!\+)|-(?!-)|(?:as|satisfies|instanceof|in)(?![\w$])/y
function nextLineContinues(s, k) {
  let j = k
  while (j < s.length && /\s/.test(s[j])) j++
  if (j >= s.length) return false
  WRAP_NEXT.lastIndex = j
  return WRAP_NEXT.test(s)
}

/** The end of the declarator list that starts at `listStart`: the top-level `;`,
 * or the newline that is not inside nesting and not a wrap. Extracted from
 * `extractModuleBindings` so the shadow scan reads a list EXACTLY the way the
 * roster does (#7700). `stopAtClose` ends it at the bracket that closes an
 * ENCLOSING group, which a `for (const k of xs)` head needs and a depth-0
 * declaration never does — left off for the extractor so its behaviour is
 * byte-identical.
 */
function declaratorListEnd(s, listStart, { stopAtClose = false } = {}) {
  let k = listStart
  let nest = 0
  let lastSig = ''
  // True once the scan has crossed a newline the ORIGINAL rule would have
  // ended the list at (#7703). The splitter's `genericEnd` refuses a
  // newline, so a list that wraps this way is split on a copy with the
  // newlines flattened to spaces — same length, so every offset holds.
  let wrapped = false
  while (k < s.length) {
    const lit = literalEnd(s, k)
    if (lit > k) { lastSig = s[lit - 1]; k = lit; continue }
    const d = s[k]
    if (d === '(' || d === '[' || d === '{') nest++
    else if (d === ')' || d === ']' || d === '}') { nest--; if (stopAtClose && nest < 0) break }
    else if (nest === 0 && d === ';') break
    // A declaration may WRAP: `let a = 1,\n    b = 2`. Ending at the
    // newline dropped every declarator past the first line — the exact
    // shape #7533 exists to see, and the reason the fix looked complete
    // while missing the formatting this repo actually uses.
    //
    // A trailing `,` or `=` continues the list, and the set stops there
    // deliberately. `=` is the in-tree shape (`export const X =\n '...'`,
    // scheduledTaskRequests.ts) and is always a continuation: every
    // operator ending in `=` — `>=`, `!==`, `+=` — is binary, and `=>`
    // ends in `>`.
    //
    // A wider set is NOT safe, and the reason is DUPLICATION rather than
    // the swallow it looks like. With `+` added, `let a = b++\nlet c =
    // f(), d = f()` runs the two statements together; `i = listStart`
    // undoes the swallow by re-walking, but the over-long list is still
    // SPLIT first, so `d` is emitted from the bogus list AND from the
    // real one — measured `a,d,c,d`. The duplicate carries a skipIndex
    // that does not match its own declaration, so that declaration stays
    // in the scanned text and reads as a reference: the false-GREEN
    // direction. Everything else that legitimately wraps (a `.` chain, a
    // `+` concatenation) either sits inside brackets or ends its line on
    // a token that can also END a statement, so it cannot be told apart
    // here without a parser.
    else if (nest === 0 && d === '\n' && lastSig !== ',' && lastSig !== '=') {
      // WRAPS the original rule could not follow (#7703). It ended the list
      // here, which dropped every later declarator SILENTLY — and for a
      // ternary initializer, truncated `init` to its condition, which is
      // usually a bare name and so read as an alias and excluded the
      // whole binding:
      //
      //   let a: Map<\n string,\n number\n> = new Map(), b = 1   ->  b gone
      //   const c = ready\n  ? mk()\n  : other(), d = mk()         ->  c, d gone
      //
      // Continuing is keyed on what CANNOT end a statement (a trailing `:`
      // `|` `&` `?` `.` `<`, or a next line that starts with an operator),
      // never on `+`/`-` at the end of the line: `b++` ends a statement.
      if (WRAP_LAST.has(lastSig) || nextLineContinues(s, k)) wrapped = true
      else break
    }
    if (!/\s/.test(d)) lastSig = d
    k++
  }
  return { end: k, wrapped }
}

export function extractModuleBindings(strippedText) {
  const s = strippedText
  const found = []
  // Matches the KEYWORD only. It used to require an identifier immediately
  // after, which is why `const { a, b } = f()` contributed nothing: the regex
  // did not match at all. The declarator LIST is parsed below (#7533).
  const decl = /(export\s+)?(let|const|var)\s+/y
  let depth = 0
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '{' || c === '(' || c === '[') { depth++; i++; continue }
    if (c === '}' || c === ')' || c === ']') { depth--; i++; continue }
    if (c === '"' || c === "'" || c === '`') {
      // stripComments leaves string CONTENT intact, so skip the span here too
      // or a `{` inside a string would unbalance the depth counter.
      let j = i + 1
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === c) { j++; break }
        if (c !== '`' && s[j] === '\n') break
        j++
      }
      i = j
      continue
    }
    if (depth === 0 && /[A-Za-z_$]/.test(c) && !/[\w$.]/.test(s[i - 1] ?? '\n')) {
      // `as const` is a TYPE ASSERTION, not a declaration, and the `const` in it
      // matched here because the character before it is a space (#7689). The
      // scan then treated whatever followed as a declarator list and swallowed
      // the NEXT statement, emitting it as an unreadable declarator:
      //
      //   export const A = [1] as const
      //   export const B = mk()          ->  A, UNPARSED('export const B = mk()'), B
      //
      // `B` survives, because `i = listStart` re-walks — so this was noise
      // rather than lost coverage, and invisible while the unreadable channel
      // was only a warning. It stops being invisible in this same change, and
      // `as const` is idiomatic: 30 declarations repo-wide hit it, and
      // `packages/dashboard/src/store/connection.ts` already uses it five times
      // at brace depth > 0, one dedent from the roster's own directory.
      //
      // Scanned back to the preceding non-whitespace character, NOT read out of a
      // fixed-width slice. The first version used `s.slice(i - 12, i)` and had
      // two bad edges, both found in review and both measured:
      //
      //   gap of exactly 10  the `a` lands at slice index 0, so the character
      //                      that would REJECT it (a `.` or a word char) falls
      //                      outside the window, the lookbehind succeeds
      //                      vacuously, and the next declaration is skipped with
      //                      NO `unreadable` entry — a silently lost binding,
      //                      and a regression against main
      //   gap of 11 or more  the guard never fires and the mis-parse returns,
      //                      which this same change makes exit 2
      //
      // `stripComments` blanks a comment to same-length spaces, so
      // `as /*abcdef*/ const` reaches the second edge and `as /*abcde*/ const`
      // the first. A CRLF line ending shifts the arithmetic by one as well
      // (`\r` is whitespace), which is a third reason the width should not have
      // been a constant.
      //
      // `wordEndingAt` is reused rather than reimplemented: it already refuses a
      // property access, for the same reason it grew that lookback in #7560 F5
      // — `o.else` is not the keyword, and `o.as` is not either.
      let w = i - 1
      while (w >= 0 && /\s/.test(s[w])) w--
      if (wordEndingAt(s, w) === 'as') { i++; continue }
      // `const` as a TYPE-PARAMETER MODIFIER (TS 5.0): `function f<const T,>(…)`,
      // `<A, const B>`. Not a declaration, and read as one it swallows the rest
      // of the line as a declarator list — since #7689 a build failure. A real
      // declaration is never directly preceded by `<` or `,`: at depth 0 the
      // only `<`/`,` that can sit before the keyword belong to a type-parameter
      // list, because `const` cannot be an operand of a comparison or a list
      // element (#7703).
      if (s.startsWith('const', i) && (s[w] === '<' || s[w] === ',')) { i++; continue }
      decl.lastIndex = i
      const m = decl.exec(s)
      if (m) {
        // The whole declaration: from after the keyword to the top-level `;`,
        // or a newline that is not inside nesting. One `let a = 1, b = 2` is a
        // single declaration with two declarators, and both must be emitted.
        const listStart = m.index + m[0].length
        const { end: k, wrapped } = declaratorListEnd(s, listStart)
        const rawList = s.slice(listStart, k)
        const list = wrapped ? rawList.replace(/[\r\n]/g, ' ') : rawList

        for (const { text: raw, offset: rawAt } of splitTopLevelWithOffsets(list, ',')) {
          const { names, unparsed } = declaratorNames(raw)
          for (const bad of unparsed) {
            // NAMED, never dropped. A declarator shape this cannot read would
            // otherwise leave its bindings unjudged and the run honestly green
            // about the ones it did judge — the silent-coverage-loss this
            // change exists to close (#7533).
            found.push({
              name: null,
              unparsed: bad,
              index: listStart + rawAt + Math.max(raw.indexOf(bad), 0),
              exported: Boolean(m[1]),
              keyword: m[2],
            })
          }
          const eq = splitTopLevel(raw, '=')
          const init = eq.length > 1 ? eq.slice(1).join('=').slice(0, 200) : null
          // A destructuring declarator has NO initializer of its own. What
          // follows its `=` is the SOURCE being destructured, and the alias
          // rule — which asks "is this binding another NAME for the value on
          // the right?" — is answering a question this declarator never posed.
          // Every name in the pattern binds a distinct PROPERTY of that source,
          // not the source itself.
          //
          // Left unguarded, one `const` bound to a bare identifier suppressed
          // the WHOLE pattern (#7688). Measured on main:
          //
          //   const { readMe, writeOnly } = ctx;          ->  []
          //   const { sessionId, phase } = store.state;   ->  []
          //   const { readMe, writeOnly } = makeCtx();    ->  [readMe, writeOnly]
          //   let   { readMe, writeOnly } = ctx;          ->  [readMe, writeOnly]
          //
          // Only the third of those is what #7687's own regression fixtures
          // used — a CALL escapes the alias rule — which is precisely why this
          // shipped uncaught. Coverage that disappears by DECLARATION FORM is
          // the defect #7533 exists to close, and `const { x, y } = SHARED` is
          // an ordinary refactor away from a roster that silently halves.
          //
          // The alias rule is NOT weakened for the shape it was written for: a
          // single-name `const ALIAS = OTHER` is still excluded (a dotted path is
          // judged by its final segment since #7698). The reason is the NOISE cost in
          // `isConstantInitializer`'s docblock (#7523), and it is worth being
          // exact about what that buys, because the tempting justification —
          // "excluding it loses nothing, the source is in the roster and gets
          // judged there" — was written here first and is FALSE. Measured over
          // the five alias-suppressed bindings live in
          // packages/dashboard/src/store/ today: four source from an IMPORT, so
          // the source is in no roster at all; the fifth,
          // `const pendingDeltas = deltaFlusher.pendingDeltas`, sources from a
          // roster entry but binds a PROPERTY of it, so a `pendingDeltas.set(k, v)`
          // is attributed to nothing. Both forms lose the coverage outright.
          //
          // What actually separates them is the hit rate. Four of those five
          // are interval constants — exactly the standing-warning noise the
          // rule exists to suppress — whereas a destructured name carries no
          // such presumption: `const { cache } = registry` binds a container,
          // and mutating it in place is the only write shape a `const` has.
          // The single-name dotted alias losing real state was a REAL residual
          // hole, filed as #7698 and closed by splitting the rule in
          // `isConstantInitializer`; it is not evidence for keeping the pattern
          // form inside the rule.
          const isPattern = /^[{[]/.test(raw.trim())
          for (const name of names) {
            if (m[2] !== 'const' || isPattern || (init !== null && !isConstantInitializer(init))) {
              found.push({
                name,
                index: listStart + rawAt + identifierOffset(raw, name),
                exported: Boolean(m[1]),
                keyword: m[2],
              })
            }
          }
        }
        // Resume at the START of the declarator list, NOT at its end. The end
        // scan above tracks brackets but NOT string spans, so a `{` or `}`
        // inside a string literal skews it — and jumping `i` past that region
        // means the OUTER loop (which does skip strings) never counts those
        // braces, leaving `depth` wrong for the whole rest of the file.
        //
        // Measured: with `i = k`, `connection.ts` lost SIX production state
        // bindings — `_prevConnectionPhase`, `_prevActiveServerId`,
        // `_prevActiveSessionId`, `_prevMessageCounts`,
        // `_prevTerminalBufferLen`, `_prevSessions` — because depth went
        // negative earlier in the file and never returned to 0. Losing coverage
        // is the unsafe direction, and it is exactly what this change was
        // written to prevent one level down.
        i = listStart
        continue
      }
    }
    i++
  }
  return found
}

// ---------------------------------------------------------------------------
// Shadowing locals (#7700)
// ---------------------------------------------------------------------------

/**
 * Where a local, parameter, catch binding, `for` head or function/class
 * declaration named `name` HIDES a module binding of that name.
 *
 * A bare-identifier scan cannot tell `seen` the module binding from `seen` the
 * local. Until #7700 that was filed as "safe, it rescues", and only half of it
 * is: a spurious READ rescues, but a spurious WRITE accuses, so
 *
 *     let seen = 0                                   // nothing touches it
 *     export function f() { let seen = 0; seen = 1 }
 *
 * reported the untouched module binding WRITE-ONLY — a hard failure — on writes
 * that belong to an unrelated local. The declaring token mattered the other
 * way: `(seen: number)`, `catch (seen)` and `for (let seen of xs)` each counted
 * as a READ of the module binding, so any function that happened to declare a
 * parameter of that name silently rescued a genuinely write-only binding.
 *
 * Returns
 *   `ranges`   `[from, to)` spans in which `name` is a different binding. The
 *              classifier DROPS a WRITE inside one. It does NOT drop a read:
 *              a shadowed read kept as a read can only rescue, so the worst a
 *              wrong range can do is lift a binding out of the failure bucket.
 *              Dropping reads too would be the more precise rule and would make
 *              every detector mistake an accusation, which is the one thing the
 *              rescue-only invariant exists to rule out. Ranges therefore err
 *              WIDE where the grammar is ambiguous.
 *   `binders`  offsets of the declaring tokens themselves. These are not
 *              references at all (not a read, not a write), and they are exact
 *              rather than wide: a token wrongly taken for a declaration is a
 *              dropped read, which accuses.
 *
 * `fileScope` is for a file that is NOT the binding's own module: there a
 * module-level declaration of the same name is a different binding too, and
 * covers the whole file. In the declaring file a depth-0 declaration IS the
 * binding and is never a shadow of itself.
 *
 * Forms handled — `let` / `const` / `var` (declarator lists, destructuring),
 * function and arrow parameters (plain, destructured, defaulted, annotated, TS
 * parameter properties, bare `x =>`), `catch (x)`, `for (let x …)` /
 * `for (const [a, x] of …)`, and function / class declarations and named
 * expressions. Scope: `let`/`const` and declarations cover their WHOLE enclosing
 * block (a closure written before the `let` it closes over is still the local's);
 * `var` covers its function body; a `for` head covers the loop; parameters cover
 * the function.
 *
 * Out of model, all on the rescue side except where stated:
 *   - NESTED defaults inside a destructuring pattern: `{ a = b ? seen : c }` —
 *     a name after `=` is skipped, but one buried in a nested default is read as
 *     a binder. Accuse-direction (a dropped read); needs a shadowed name inside
 *     a default of a destructured parameter, and no occurrence exists.
 *   - JSX text containing an apostrophe, a regex literal containing a quote and
 *     a template `${…}` holding braces: brace matching steps over quotes and
 *     backticks like `extractModuleBindings` does, so a stray quote skews the
 *     block ends in THAT file. An unmatched `{` is taken to end at the end of
 *     the file, which is wide, not narrow.
 *   - A function type's parameter list (`let cb: (seen: number) => void`) reads
 *     as a parameter list; its range runs to the end of the statement. Wide.
 *   - An EXPRESSION-bodied arrow ends at the first unbalanced close, top-level
 *     `;` / `,` or a newline the next line does not continue. A body wrapped
 *     some other way ends early, leaving a write after the wrap undropped.
 *     Accuse-direction, and needs a parameter of the binding's name assigned
 *     inside an unusually wrapped expression body.
 *   - `with`, `eval` and `new Function` can bind names no scan can see.
 */
export function shadowScan(s, name, { fileScope = false } = {}) {
  const ranges = []
  const binders = new Set()
  const out = { ranges, binders }
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const tokenRe = new RegExp(`(?<![\\w$.])${esc}(?![\\w$])`)
  if (!tokenRe.test(s)) return out

  const close = bracketPairs(s)
  const fnBodies = new Set()
  const stack = []
  const closeEnd = (open) => Math.min((close.get(open) ?? s.length) + 1, s.length)

  /** Offsets within `text` of the tokens that DECLARE `name` there. */
  const bindersIn = (text) => {
    const offs = []
    const lead = text.length - text.trimStart().length
    let body = text.slice(lead)
    let at = lead
    const strip = /^(?:(?:public|private|protected|readonly|override)\s+)+|^\.\.\.\s*/
    for (let m = strip.exec(body); m; m = strip.exec(body)) { body = body.slice(m[0].length); at += m[0].length }
    if (/^[{[]/.test(body)) {
      const end = matchingBracket(body)
      const span = body.slice(0, end === -1 ? body.length : end + 1)
      const re = new RegExp(`(?<![\\w$.])${esc}(?![\\w$])`, 'g')
      for (let m = re.exec(span); m; m = re.exec(span)) {
        const after = span.slice(m.index + name.length).match(/^\s*(\S)/)
        const before = span.slice(0, m.index).match(/(\S)\s*$/)
        // `{ seen: x }` names a KEY; `{ x = seen }` reads a DEFAULT.
        if (after && after[1] === ':') continue
        if (before && before[1] === '=') continue
        offs.push(at + m.index)
      }
    } else if (new RegExp(`^${esc}(?![\\w$])`).test(body)) {
      offs.push(at)
    }
    return offs
  }

  /** Record binders found in one list of declarators / parameters. Returns true
   *  if any matched. */
  const bindList = (list, base) => {
    let any = false
    if (!tokenRe.test(list)) return false
    for (const part of splitTopLevelWithOffsets(list, ',')) {
      for (const off of bindersIn(part.text)) { binders.add(base + part.offset + off); any = true }
    }
    return any
  }

  const skipWs = (k) => { while (k < s.length && /\s/.test(s[k])) k++; return k }
  const wordBefore = (k) => {
    let j = k - 1
    while (j >= 0 && /\s/.test(s[j])) j--
    return wordEndingAt(s, j)
  }

  /** The end of an expression-bodied arrow starting at `k`. */
  const exprEnd = (k) => {
    let nest = 0
    let lastSig = ''
    while (k < s.length) {
      const c = s[k]
      if (c === '"' || c === "'" || c === '`') { k = literalSkip(s, k); lastSig = c; continue }
      if (c === '(' || c === '[' || c === '{') nest++
      else if (c === ')' || c === ']' || c === '}') { if (nest === 0) return k; nest-- }
      else if (nest === 0 && (c === ';' || c === ',')) return k
      else if (nest === 0 && c === '\n') {
        if (!/[=+\-*/%&|?:,.<(\[!~^>]/.test(lastSig) && !nextLineContinues(s, k)) return k
      }
      if (!/\s/.test(c)) lastSig = c
      k++
    }
    return s.length
  }

  /** From just past a `:` in a return-type position, the index of the `=>` or
   *  body `{` that ends the type, or -1. */
  const typeEnd = (k) => {
    let nest = 0
    let lastSig = ':'
    while (k < s.length) {
      const c = s[k]
      if (c === '"' || c === "'" || c === '`') { k = literalSkip(s, k); lastSig = c; continue }
      if (c === '=' && s[k + 1] === '>') { if (nest === 0) return k; k += 2; lastSig = '>'; continue }
      if (c === '{') {
        if (nest === 0 && !/[:|&<,]/.test(lastSig)) return k
        nest++
      } else if (c === '(' || c === '[' || c === '<') nest++
      else if (c === ')' || c === ']' || c === '}' || c === '>') { if (nest === 0) return -1; nest-- }
      else if (nest === 0 && (c === ';' || c === '=' || c === ',')) return -1
      else if (nest === 0 && c === '\n' && !/[:|&<,(]/.test(lastSig) && !nextLineContinues(s, k)) return -1
      if (!/\s/.test(c)) lastSig = c
      k++
    }
    return -1
  }

  /** What follows the `)` at `closeIdx`: a function body or an arrow. */
  const bodyAfterParams = (closeIdx) => {
    let j = skipWs(closeIdx + 1)
    if (s[j] === ':') {
      j = typeEnd(j + 1)
      if (j === -1) return null
    }
    if (s[j] === '=' && s[j + 1] === '>') {
      const k = skipWs(j + 2)
      if (s[k] === '{') return { brace: k, end: closeEnd(k) }
      return { brace: -1, end: exprEnd(k) }
    }
    if (s[j] === '{') return { brace: j, end: closeEnd(j) }
    return null
  }

  const CONTROL_HEAD = new Set(['if', 'while', 'for', 'switch', 'with', 'await'])

  const onParen = (open) => {
    const closeIdx = close.get(open)
    if (closeIdx === undefined) return
    const pw = wordBefore(open)
    if (CONTROL_HEAD.has(pw)) return
    const body = bodyAfterParams(closeIdx)
    if (!body) return
    if (body.brace !== -1 && pw !== 'catch') fnBodies.add(body.brace)
    if (bindList(s.slice(open + 1, closeIdx), open + 1)) ranges.push([open, body.end])
  }

  const nearestBlock = () => {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k].ch === '{') return stack[k].idx
    return -1
  }
  const nearestFunction = () => {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k].ch === '{' && fnBodies.has(stack[k].idx)) return stack[k].idx
    return -1
  }

  /** Cover a declaration's scope, or — at module level — the whole file when the
   *  file is not the binding's own, and nothing when it is (the binding). */
  const scopeOf = (blockIdx, bindersBefore) => {
    if (blockIdx !== -1) { ranges.push([blockIdx, closeEnd(blockIdx)]); return }
    if (fileScope) { ranges.push([0, s.length]); return }
    // Depth 0 of the declaring file: this IS the module binding. Un-record the
    // binders so it is not mistaken for a local of its own.
    for (const b of [...binders]) if (!bindersBefore.has(b)) binders.delete(b)
  }

  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '"' || c === "'" || c === '`') { i = literalSkip(s, i); continue }
    if (c === '{' || c === '[') { stack.push({ ch: c, idx: i }); i++; continue }
    if (c === '(') { onParen(i); stack.push({ ch: c, idx: i }); i++; continue }
    if (c === '}' || c === ']' || c === ')') { stack.pop(); i++; continue }
    if (!/[A-Za-z_$]/.test(c)) { i++; continue }
    const w = /[A-Za-z_$][\w$]*/y
    w.lastIndex = i
    const word = w.exec(s)[0]
    const end = i + word.length
    if (s[i - 1] === '.') { i = end; continue }

    if (word === 'let' || word === 'const' || word === 'var') {
      let p = i - 1
      while (p >= 0 && /\s/.test(s[p])) p--
      const skip =
        wordEndingAt(s, p) === 'as' ||
        (word === 'const' && (s[p] === '<' || s[p] === ','))
      const ws = /\s+/y
      ws.lastIndex = end
      const m = ws.exec(s)
      if (!skip && m) {
        const listStart = end + m[0].length
        const { end: listEnd, wrapped } = declaratorListEnd(s, listStart, { stopAtClose: true })
        const raw = s.slice(listStart, listEnd)
        const list = wrapped ? raw.replace(/[\r\n]/g, ' ') : raw
        const before = new Set(binders)
        if (bindList(list, listStart)) {
          const top = stack[stack.length - 1]
          const forHead = top && top.ch === '(' && /^(?:for|await)$/.test(wordBefore(top.idx))
          if (word === 'var') scopeOf(nearestFunction(), before)
          else if (forHead) {
            const closeIdx = close.get(top.idx) ?? s.length
            const j = skipWs(closeIdx + 1)
            ranges.push([top.idx, s[j] === '{' ? closeEnd(j) : exprEnd(j)])
          } else scopeOf(nearestBlock(), before)
        }
      }
      i = end
      continue
    }

    if (word === 'function' || word === 'class') {
      const nm = /\s*\*?\s*([A-Za-z_$][\w$]*)/y
      nm.lastIndex = end
      const m = nm.exec(s)
      if (m && m[1] === name) {
        const at = nm.lastIndex - name.length
        // Statement position decides declaration (the whole block) from
        // expression (only its own body). Leading modifiers are part of it.
        let first = i
        for (;;) {
          let k = first - 1
          while (k >= 0 && /\s/.test(s[k])) k--
          const mw = wordEndingAt(s, k)
          if (!/^(?:async|export|default|declare|abstract)$/.test(mw)) break
          first = k - mw.length + 1
        }
        const before = new Set(binders)
        binders.add(at)
        if (atStatementStart(s, first)) scopeOf(nearestBlock(), before)
        else {
          let bodyEnd = -1
          if (word === 'function') {
            const open = s.indexOf('(', nm.lastIndex)
            const cl = open === -1 ? undefined : close.get(open)
            const b = cl === undefined ? null : bodyAfterParams(cl)
            if (b) bodyEnd = b.end
          } else {
            const open = s.indexOf('{', nm.lastIndex)
            if (open !== -1) bodyEnd = closeEnd(open)
          }
          ranges.push([i, bodyEnd === -1 ? s.length : bodyEnd])
        }
      }
      i = end
      continue
    }

    if (word === name) {
      const arrow = /\s*=>/y
      arrow.lastIndex = end
      if (arrow.test(s)) {
        binders.add(i)
        const k = skipWs(arrow.lastIndex)
        if (s[k] === '{') fnBodies.add(k)
        ranges.push([i, s[k] === '{' ? closeEnd(k) : exprEnd(k)])
      }
    }
    i = end
  }
  return out
}

/** Matching `{}` `()` `[]` pairs as `open -> close`. An unmatched opener maps to
 *  nothing, and callers treat that as "to the end of the file" — wide, never
 *  narrow. Steps over quoted spans only, like `extractModuleBindings`' own
 *  walker, so it stays linear (`literalEnd`'s regex heuristic is not). */
function bracketPairs(s) {
  const pairs = new Map()
  const stack = []
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '"' || c === "'" || c === '`') { i = literalSkip(s, i) - 1; continue }
    if (c === '{' || c === '(' || c === '[') stack.push(i)
    else if (c === '}' || c === ')' || c === ']') {
      const o = stack.pop()
      if (o !== undefined) pairs.set(o, i)
    }
  }
  return pairs
}

/** The index just past the quoted span starting at `i`. A quoted string cannot
 *  span a newline, so a stray apostrophe costs one line, not the file. */
function literalSkip(s, i) {
  const q = s[i]
  let j = i + 1
  while (j < s.length) {
    if (s[j] === '\\') { j += 2; continue }
    if (s[j] === q) return j + 1
    if (q !== '`' && s[j] === '\n') return j
    j++
  }
  return s.length
}

// ---------------------------------------------------------------------------
// Target analysis
// ---------------------------------------------------------------------------

/**
 * Allowlist hygiene, the failure/warning split and the stats — shared by both
 * target kinds so there is exactly one place where "written but never read"
 * becomes a failure.
 *
 * `perName` maps a roster KEY to `{reads, writes}`; `subject(key)` renders that
 * key for a human.
 */
function judge({ keys, perName, allow, noun, rosterLabel, subject, unreferencedTail, fileCount, unreadable = [] }) {
  // Allowlist hygiene FIRST: a bad entry means the lint's own configuration no
  // longer describes the code, which is a cannot-check rather than a finding.
  for (const [key, why] of Object.entries(allow)) {
    if (!keys.includes(key)) {
      throw new CannotCheckError(
        `allowlist names '${key}', which is not declared on ${rosterLabel}. Remove the stale entry.`,
      )
    }
    if (typeof why !== 'string' || why.trim() === '') {
      throw new CannotCheckError(
        `allowlist entry '${key}' has no justification. Every exemption must say why.`,
      )
    }
    const { reads } = perName.get(key)
    if (reads.length > 0) {
      throw new CannotCheckError(
        `allowlist entry '${key}' is stale — the ${noun} now has ${reads.length} read(s), ` +
        `first at ${reads[0]}. Remove the exemption.`,
      )
    }
  }

  const failures = []
  const warnings = []
  let totalRefs = 0
  for (const key of keys) {
    const { reads, writes } = perName.get(key)
    totalRefs += reads.length + writes.length
    if (Object.prototype.hasOwnProperty.call(allow, key)) continue
    if (reads.length > 0) continue
    if (writes.length > 0) {
      failures.push(
        `${subject(key)} is WRITE-ONLY: ${writes.length} write site(s), 0 reads.\n` +
        writes.map((w) => `      write: ${w}`).join('\n') +
        `\n      Nothing consumes this ${noun}. Delete it and its writes, or add an allowlist ` +
        'entry with a justification.',
      )
    } else {
      warnings.push(`${subject(key)} is UNREFERENCED ${unreferencedTail}`)
    }
  }

  return {
    fields: keys,
    perName,
    failures,
    warnings,
    // Declarators the extractor could not read. Reported by the CLI as errors
    // and forced to exit 2, but kept SEPARATE from `failures` so a write-only
    // finding is never renamed into a cannot-check, and vice versa (#7689).
    unreadable,
    stats: {
      noun,
      fields: keys.length,
      files: fileCount,
      references: totalRefs,
      withReads: keys.filter((k) => perName.get(k).reads.length > 0).length,
      writeOnly: failures.length,
      unreferenced: warnings.length,
      allowlisted: Object.keys(allow).length,
    },
  }
}

/**
 * Analyse one target from in-memory sources.
 *
 * kind 'interface' (the default) takes `{declText, interfaceName, followExtends,
 * receivers, sources, inPlaceMutationIsWrite, allow}`.
 *
 * `inPlaceMutationIsWrite` was module-bindings-only until #7532, and the
 * interface path did not merely default it OFF — it never threaded it, so
 * setting it on an interface TARGET was a silent no-op. A configuration key
 * that changes nothing and says nothing is the shape this file exists to
 * catch, so it is wired on both kinds now whatever its value.
 *
 * kind 'module-bindings' takes `{declSources, sources, inPlaceMutationIsWrite, allow}`,
 * where `declSources` are the files whose module-level state forms the roster
 * and `sources` is the full non-test scan set (which normally CONTAINS them).
 *
 * @returns {{fields: string[], perName: Map, failures: string[], warnings: string[], stats: object}}
 * @throws {CannotCheckError}
 */
export function analyzeTarget(opts) {
  return (opts.kind ?? 'interface') === 'module-bindings'
    ? analyzeModuleBindings(opts)
    : analyzeInterfaceTarget(opts)
}

function analyzeInterfaceTarget({ declText, interfaceName, followExtends = false, receivers, sources, inPlaceMutationIsWrite = false, allow = {} }) {
  if (!sources || sources.length === 0) {
    throw new CannotCheckError(
      `${interfaceName}: no source files to scan. An empty scan set reports every field clean, ` +
      'which is the one answer a guard must never give.',
    )
  }
  const { fields, unparsed } = extractInterfaceFieldsDetailed(declText, interfaceName, { followExtends })
  const stripped = sources.map((s) => ({ path: s.path, text: stripComments(s.text) }))

  const perName = new Map()
  for (const field of fields) {
    const reads = []
    const writes = []
    for (const s of stripped) {
      const r = classifyReferences(s.text, field, receivers, { inPlaceMutationIsWrite })
      for (const line of r.reads) reads.push(`${s.path}:${line}`)
      for (const line of r.writes) writes.push(`${s.path}:${line}`)
    }
    perName.set(field, { reads, writes })
  }

  return judge({
    keys: fields,
    perName,
    allow,
    noun: 'field',
    rosterLabel: interfaceName,
    subject: (f) => `${interfaceName}.${f}`,
    unreferencedTail:
      `through ${receivers.map((r) => `${r}.`).join(' / ')} — 0 reads, 0 writes. Either dead ` +
      'state, or reached by an alias/closure this lint cannot see. Not a failure (see the header).',
    fileCount: sources.length,
    unreadable: unparsed.map((u) => `${interfaceName} member: ${u}`),
  })
}

function analyzeModuleBindings({ declSources, sources, inPlaceMutationIsWrite = false, allow = {} }) {
  if (!sources || sources.length === 0) {
    throw new CannotCheckError(
      'module bindings: no source files to scan. An empty scan set reports every binding clean, ' +
      'which is the one answer a guard must never give.',
    )
  }
  if (!declSources || declSources.length === 0) {
    throw new CannotCheckError(
      'module bindings: no declaring file was discovered. The roster would be empty and every ' +
      'run green — "cannot check" is not "nothing to check".',
    )
  }

  const prepare = (text) => blankModuleClauses(stripComments(text))
  const byPath = new Map(sources.map((s) => [s.path, prepare(s.text)]))
  const declPrepared = declSources.map((s) => ({
    path: s.path,
    text: byPath.get(s.path) ?? prepare(s.text),
  }))

  // Two decl files may each declare a PRIVATE binding of the same name — the
  // dashboard store has two `const pending = new Map()` today — and that is
  // fine, because a private binding is only ever classified inside its own
  // module. Two EXPORTED bindings sharing a name is not fine: the cross-file
  // bare-identifier scan cannot tell which one an importer meant, and the
  // wrong answer would be a silent rescue. Refuse rather than guess.
  const exportedSeen = new Map()
  const unreadable = []
  const keys = []
  const perName = new Map()
  for (const decl of declPrepared) {
    for (const b of extractModuleBindings(decl.text)) {
      if (b.name === null) {
        // A declarator the extractor could not read. REPORTED, never dropped:
        // its bindings go unjudged either way, and the difference between a
        // silent gap and a named one is the whole point of #7533. It WAS not
        // fatal, on the reasoning that main's extractor did not read these
        // declarations either (it emitted entries literally named `const` for
        // them), so failing would red the build over a shape #7533 did not
        // introduce. #7689 is the tightening that note anticipated: the count
        // reached a measured zero, so there was nothing left to grandfather.
        unreadable.push(`${decl.path}: ${b.unparsed.replace(/\s+/g, ' ').slice(0, 80)}`)
        continue
      }
      if (b.exported) {
        if (exportedSeen.has(b.name)) {
          throw new CannotCheckError(
            `two files export a module-level binding named '${b.name}' ` +
            `(${exportedSeen.get(b.name)} and ${decl.path}). A bare-identifier scan cannot tell ` +
            'them apart, so neither can be classified honestly.',
          )
        }
        exportedSeen.set(b.name, decl.path)
      }
      const key = `${decl.path}::${b.name}`
      const own = classifyBindingReferences(decl.text, b.name, {
        skipIndex: b.index,
        inPlaceMutationIsWrite,
      })
      const reads = own.reads.map((l) => `${decl.path}:${l}`)
      const writes = own.writes.map((l) => `${decl.path}:${l}`)
      // A binding that is NOT exported cannot be named outside its own module,
      // so its scan set is exactly that module — which also keeps a same-named
      // local in an unrelated file from rescuing it. Only an exported binding
      // is worth scanning the package for.
      if (b.exported) {
        for (const s of sources) {
          if (s.path === decl.path) continue
          const r = classifyBindingReferences(byPath.get(s.path), b.name, { inPlaceMutationIsWrite, foreignFile: true })
          for (const line of r.reads) reads.push(`${s.path}:${line}`)
          for (const line of r.writes) writes.push(`${s.path}:${line}`)
        }
      }
      keys.push(key)
      perName.set(key, { reads, writes })
    }
  }

  // NOT A THROW, and that is the whole design (#7689). An unreadable declarator
  // must RED the run — its bindings are unjudged while everything else reports
  // clean, which is "cannot check" read as "nothing to check" — but throwing
  // here pre-empts `judge()` and MASKS real findings. Measured: an unreadable
  // declarator in one file suppressed a genuine
  // `store/b.ts::deadState is WRITE-ONLY` in another. One problem hiding
  // another is not an improvement on one problem being silent.
  //
  // So it is DATA on the result, and the CLI decides the exit code: failures
  // print as themselves, unreadable declarators print as themselves, and the
  // run exits 2 because "I could not check part of this" outranks "I checked it
  // and it is wrong". It also lets the OTHER target finish, which a throw did
  // not.
  //
  // FATAL rather than the `::warning::` it was, because the count decided it:
  // both shipped targets contain ZERO unreadable declarators today, so #7533's
  // argument — that the previous extractor did not read these either, and
  // failing would red the build over a shape it did not introduce — has nothing
  // left to grandfather. What it closes is PARTIAL EROSION: a roster of exactly
  // zero already raises CannotCheckError, but that is one direction only, and
  // misses a refactor that pushes most of the roster into this bucket and
  // leaves the run green over what remains.

  // This THROWS, so it pre-empts the `unreadable` list that `judge()` would
  // otherwise carry to the CLI — and the case where both conditions hold is
  // exactly the one where that list is the useful half: a refactor that makes
  // every declaration unreadable empties the roster, and "ZERO bindings" says
  // so without saying WHY.
  //
  // An earlier draft of this change claimed the ordering solved that. It did
  // not: moving the naming into `runCli` put it BEHIND this throw rather than
  // in front of it, and the comment asserting otherwise was a stronger claim
  // than the code performed — the shape this file catalogues (#7689 review).
  // The declarators are named HERE instead, so nothing is lost whichever
  // condition fires first.
  if (keys.length === 0) {
    throw new CannotCheckError(
      `${declSources.length} declaring file(s) yielded ZERO module-level bindings. Either they ` +
      'hold no state any more or the extractor no longer understands their shape — both are ' +
      '"cannot check", not "clean".' +
      (unreadable.length > 0
        ? `\n      ${unreadable.length} declarator(s) could not be read, which is probably why:\n` +
          unreadable.map((u) => `      unread declarator: ${u}`).join('\n')
        : ''),
    )
  }

  return judge({
    unreadable,
    keys,
    perName,
    allow,
    noun: 'binding',
    rosterLabel: 'any scanned module',
    subject: (k) => k,
    unreferencedTail:
      '— 0 reads, 0 writes. Either dead state, or reached only from a test file, a destructure ' +
      'or an alias this lint cannot see. Not a failure (see the header).',
    fileCount: sources.length,
  })
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function listSources(root, dir) {
  const abs = join(root, dir)
  let entries
  try {
    entries = readdirSync(abs, { withFileTypes: true, recursive: true })
  } catch (err) {
    throw new CannotCheckError(`scan dir '${dir}' is unreadable (${err.code || err.message})`)
  }
  const out = []
  for (const e of entries) {
    if (!e.isFile()) continue
    if (!SOURCE_EXT.some((ext) => e.name.endsWith(ext))) continue
    const full = join(e.parentPath ?? e.path, e.name)
    const rel = relative(root, full).split(sep).join('/')
    if (TEST_PATH.test(rel)) continue
    out.push(rel)
  }
  return out.sort()
}

export function runCli(argv = process.argv.slice(2)) {
  const rootIdx = argv.indexOf('--root')
  const root = rootIdx === -1 ? REPO_ROOT : resolve(argv[rootIdx + 1] ?? '')
  const quiet = argv.includes('--quiet')
  const verbose = argv.includes('--verbose')
  const log = (...a) => { if (!quiet) console.log(...a) }

  let failed = 0
  // Counted separately from `failed`, because they are different verdicts and
  // the exit code has to say which: 2 ("I could not check part of this")
  // outranks 1 ("I checked it and it is wrong"). Accumulated across targets so
  // one target's gap cannot stop the other from being reported (#7689).
  let uncheckable = 0
  // Whole-target cannot-checks (a zero roster, a stale allowlist entry, two
  // exported bindings sharing a name, an unreadable declaring file). They used
  // to `return 2` from INSIDE this loop, so a cannot-check in the first target
  // skipped the second entirely — the masking #7689 removed for the
  // `unreadable` channel, left open for every other cannot-check (#7703).
  // Collected here and decided ONCE, after every target has been reported.
  let uncheckableTargets = 0
  for (const target of TARGETS) {
    const kind = target.kind ?? 'interface'
    const readSource = (rel) => ({ path: rel, text: readFileSync(join(root, rel), 'utf8') })

    let declText = null
    if (kind === 'interface') {
      try {
        declText = readFileSync(join(root, target.declFile), 'utf8')
      } catch (err) {
        console.error(
          `::error::[write-only-ctx] ${target.id}: cannot read ${target.declFile} ` +
          `(${err.code || err.message}). Moved or renamed? Update TARGETS in ` +
          'scripts/lint-write-only-ctx-fields.mjs.',
        )
        uncheckableTargets++
        continue
      }
    }

    let result
    try {
      const paths = target.scanDirs.flatMap((d) => listSources(root, d))
      result = kind === 'module-bindings'
        ? analyzeTarget({
          kind,
          declSources: target.declDirs.flatMap((d) => listSources(root, d)).map(readSource),
          sources: paths.map(readSource),
          inPlaceMutationIsWrite: target.inPlaceMutationIsWrite,
          allow: target.allow,
        })
        : analyzeTarget({
          kind,
          declText,
          interfaceName: target.interfaceName,
          followExtends: target.followExtends,
          receivers: target.receivers,
          inPlaceMutationIsWrite: target.inPlaceMutationIsWrite,
          allow: target.allow,
          sources: paths.map(readSource),
        })
    } catch (err) {
      if (err instanceof CannotCheckError) {
        console.error(`::error::[write-only-ctx] ${target.id}: CANNOT CHECK — ${err.message}`)
        uncheckableTargets++
        continue
      }
      throw err
    }

    const { stats, failures, warnings, perName } = result
    log(
      `[write-only-ctx] ${target.id}: ${stats.fields} ${stats.noun}(s), ${stats.files} source ` +
      `file(s), ${stats.references} reference(s) classified — ${stats.withReads} read, ` +
      `${stats.writeOnly} write-only, ${stats.unreferenced} unreferenced, ` +
      `${stats.allowlisted} allowlisted.`,
    )
    if (verbose) {
      for (const [key, { reads, writes }] of perName) {
        log(`  ${String(reads.length).padStart(3)}r ${String(writes.length).padStart(3)}w  ${key}`)
      }
    }
    for (const w of warnings) console.warn(`::warning::[write-only-ctx] ${target.id}: ${w}`)
    for (const f of failures) {
      failed++
      console.error(`::error::[write-only-ctx] ${target.id}: ${f}`)
    }
    // AFTER the failures, not instead of them. These are declarators the
    // extractor could not read: their bindings are unjudged while everything
    // above reports clean, so the run must red — but it must not swallow the
    // findings it DID make, which is what throwing from the analysis did.
    for (const u of result.unreadable ?? []) {
      uncheckable++
      console.error(
        `::error::[write-only-ctx] ${target.id}: CANNOT CHECK — unread declarator: ${u}\n` +
        '      Its bindings are outside the roster and go unjudged. Flatten the pattern, or ' +
        'extend declaratorNames to read it.',
      )
    }
  }

  if (failed > 0) {
    console.error(
      `\n[write-only-ctx] FAIL — ${failed} field(s)/binding(s) written but never read. See the ` +
      'header of scripts/lint-write-only-ctx-fields.mjs for the heuristic and its limits.',
    )
  }
  // Checked AFTER the failure report so both are visible, and returned FIRST so
  // the exit code names the stronger verdict: a run that could not check part
  // of its subject is not merely a run with findings (#7689).
  if (uncheckableTargets > 0) {
    console.error(
      `\n[write-only-ctx] CANNOT CHECK — ${uncheckableTargets} target(s) could not be checked ` +
      'at all, so nothing in them was judged.',
    )
  }
  if (uncheckable > 0) {
    console.error(
      `\n[write-only-ctx] CANNOT CHECK — ${uncheckable} declarator(s) could not be read, so ` +
      'their bindings were never judged. A guard that reports clean over state it did not ' +
      'look at is the failure mode this lint exists to catch.',
    )
  }
  if (uncheckable > 0 || uncheckableTargets > 0) return 2
  if (failed > 0) return 1
  log('[write-only-ctx] OK — no guarded state is written without a reader.')
  return 0
}

if (isEntryPoint(import.meta.url)) {
  process.exit(runCli())
}
