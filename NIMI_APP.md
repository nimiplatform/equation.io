# Equation.io

Equation.io adapted for Nimi Desktop and Hosted Web. Plot 2D curves, implicit equations, inequalities, complex domain coloring, vector fields, ODE simulations, probability distributions, CSV scatter data, and 3D surfaces compiled live to WebGL—then pair the canvas with the streaming Nimi AI Math Tutor and Nimi PC Saved Worksheets.

## First steps

1. Open the app to land immediately on a live interactive WebGL graph—no sign-in is required for typing equations, dragging parameter sliders, browsing the built-in examples gallery, dropping CSV data files, taking PNG screenshots, or recording animations.
2. Edit expressions directly in the floating equations panel (one row per equation, parameter, comment, or `view(...)` rule), drag points on the canvas, or press **Ctrl+K** (**Cmd+K** on macOS) to browse visual examples.
3. Click **ai** in the equations panel footer to describe a curve, physics model, or calculus concept in plain language, review validated Equation.io rows with explicit confirmation before **Insert into Graph** or **Replace Graph**, or explain the equations currently plotted on screen.
4. Click **save** in the equations panel footer to save the current graphing notebook to your Nimi PC and reopen or delete named worksheets across sessions.

## Models and configuration

All AI routing and credentials are managed by Nimi Center on your Nimi PC. This app never asks for or stores third-party provider API keys.

- **AI Math & Graphing Tutor (`tutor`, required for AI features):** Powers natural-language-to-equation generation, step-by-step explanations of currently plotted expressions, error diagnosis, and interactive parameter suggestions via streaming text generation.

## Data handling and storage

- **Before connecting Nimi:** Equations, URL hash state, theme preference, and dropped CSV files (`IndexedDB`) remain strictly inside your browser session. Nothing is written to your Nimi PC until you connect and save explicitly.
- **Nimi PC Saved Worksheets (when connected):** Saving a worksheet writes named graphing notebooks into your Nimi PC Runtime managed JSON storage (`worksheets/index.json` and per-worksheet documents under `worksheets/items/`), with explicit write confirmation.
- **Explicit saving only:** Local edits and URL-encoded graphs are never silently merged into an authenticated Nimi PC account, and connecting never triggers automatic import prompts. Open **Worksheets** and click **Save to Nimi PC** whenever you choose to store the current graph.
- **Transient disconnect vs. sign-out or account switch:** A transient Nimi PC disconnect aborts in-flight AI streams while keeping your active graph equations intact. Signing out, revoking access, or switching accounts aborts active AI streams, clears previous tutor output, and purges cached Nimi PC worksheet listings from memory without erasing your current canvas.

## Known limitations

- **WebGL2 requirement:** GPU plotting requires a browser or desktop runtime with WebGL2 enabled.
- **CSV data files stay device-local:** Worksheets save your equation rows (including `open("file.csv", hash)` references), while dropped CSV byte payloads remain in local browser IndexedDB (`filestore`). Re-drop the CSV on another device if a worksheet references local data.
- **Separate Desktop and Web storage partitions:** Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Nimi Runtime storage partitions. Copy/paste equation rows (one per line) to move a graph across partitions or upstream Equation.io.
- **Offline state:** If your Nimi PC disconnects mid-session, AI Tutor and Nimi PC Worksheet actions report the disconnected state clearly without claiming a save succeeded; live graphing and local editing remain available at all times.

## Help and source

- Nimi adaptation repository: https://github.com/nimiplatform/equation.io
- Issue tracker and support: [Nimi Issues](https://github.com/nimiplatform/nimi/issues)
- Upstream project (MIT): https://github.com/aantthony/equation.io
