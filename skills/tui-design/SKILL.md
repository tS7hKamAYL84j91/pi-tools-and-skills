---
name: tui-design
description: Design or review terminal interfaces: cell layout, keyboard access, color and OSC fallbacks, rendering, and multiplexer tests.
---

# Terminal interfaces

**Choose the screen by what should survive exit.** Keep logs, command results, and inline pickers in scrollback. Use the alternate screen for a full-screen app. Restore the screen, cursor, input mode, and styles on normal exit, errors, and handled signals. Prefer the host's existing TUI components to hand-written escape sequences.

**Measure cells, not string length.** Clip and wrap at display width without splitting wide glyphs or escape sequences. Make the selected row visible after resize. Give every action a keyboard path; pair status colors with labels or symbols that also work in plain text.

**Treat terminal features as optional.** ANSI colors follow the user's palette; check light and dark themes. True color, OSC 8 links, and OSC 11 background queries may be unavailable over SSH or a multiplexer. Keep the text usable without them. Use OSC 52 clipboard writes only for a deliberate copy action; never enable clipboard forwarding as a prerequisite. Do not emit control sequences from untrusted labels or messages.

**Render on change.** Wake on input, resize, or new data. Batch writes and skip unchanged frames. Animate only while there is progress to communicate; an idle view should not redraw to look alive.

**Verify in a disposable terminal.** Exercise keyboard-only navigation at 80×24 and a narrower size, resize while an item is selected, disable color, and check that quit restores the shell. When behavior depends on tmux or Zellij, test in that multiplexer rather than relying on a screenshot. Never direct test keystrokes to the user's active pane. For this repo's sidebar, see the [Agent Hub pane guide](../../agent-hub-pane/README.md) for the supported test commands.

Further reading: [Toby's TUI Design Guide](https://gist.github.com/toby/bf1325449585be869a6b01a03d4cac44).
