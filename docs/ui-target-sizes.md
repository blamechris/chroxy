# Tap target implementation examples

Two ways to satisfy it, in order of preference:

1. **Grow the visible control** — `minHeight: 44` / `minWidth: 44` (RN), `min-height: 44px` /
   `min-width: 44px` (dashboard CSS). Prefer this whenever the layout has the room; the target
   then matches what the user sees. This is what #4893 did for `conversationIdRow` (32 → 44) and
   #5634 for the permission Approve/Deny buttons.
2. **`hitSlop`** — for compact, information-dense rows where growing the visible element would
   break the layout (#4876's session-header badges, #3914's CheckInChip). Mobile app only:
   `hitSlop` is a React Native prop and does **not** exist in the dashboard, which must use
   padding or spacing instead.

