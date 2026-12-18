# Equation.io

Equation.io adapted for Nimi Desktop and Hosted Web. Plot 2D curves, implicit equations, inequalities, complex domain coloring, vector fields, ODE simulations, probability distributions, CSV scatter data, and 3D surfaces compiled live to WebGL—then pair the canvas with the streaming Nimi AI Math Tutor and Nimi PC Saved Worksheets.

## First steps

1. Open the app to land immediately on a live interactive WebGL graph—no sign-in is required for typing equations, dragging parameter sliders, browsing the built-in examples gallery, dropping CSV data files, taking PNG screenshots, or recording animations.
2. Edit expressions directly in the floating equations panel (one row per equation, parameter, comment, or `view(...)` rule), drag points on the canvas, or press **Ctrl+K** (**Cmd+K** on macOS) to browse visual examples.
3. Click **AI Tutor** in the equations panel to describe a curve, physics model, or calculus concept in plain language, generate validated Equation.io rows with one-click **Insert into Graph** or **Replace Graph**, or explain the equations currently plotted on screen.
4. Click **Worksheets** in the equations panel to save the current graphing notebook to your Nimi PC and reopen or delete named worksheets across sessions.

## Models and configuration

All AI routing and credentials are managed by Nimi Center on your Nimi PC. This app never asks for or stores third-party provider API keys.

- **AI Math & Graphing Tutor (`tutor`, required for AI features):** Powers natural-language-to-equation generation, step-by-step explanations of currently plotted expressions, error diagnosis, and interactive parameter suggestions via streaming text generation.

## Data handling and storage

- **Guest mode (before connecting Nimi):** Equations, URL hash state, theme preference, local guest quick-drafts, and dropped CSV files (`IndexedDB`) remain strictly inside your browser session. Nothing is written to your Nimi PC until you connect and save explicitly.
- **Nimi PC Saved Worksheets (when connected):** Saving a worksheet writes named graphing notebooks into your Nimi PC Runtime managed JSON storage (`worksheets/index.json` and per-worksheet documents under `worksheets/items/`), with clear connection status and explicit write confirmation.
- **Guest-draft isolation:** Guest edits or local quick-drafts are never silently merged into an authenticated Nimi PC account. When you connect with an unsaved local guest graph, the Worksheets panel asks once whether you want to save that guest graph to your Nimi PC or dismiss the prompt.
- **Sign-out, revocation, or account switch:** Any active AI Math Tutor stream is aborted immediately, tutor output from the previous session is cleared, and authenticated Nimi PC worksheet listings are purged from memory.

## Known limitations

- **WebGL2 requirement:** GPU plotting requires a browser or desktop runtime with WebGL2 enabled.
- **CSV data files stay device-local:** Worksheets save your equation rows (including `open("file.csv", hash)` references), while dropped CSV byte payloads remain in local browser IndexedDB (`filestore`). Re-drop the CSV on another device if a worksheet references local data.
- **Separate Desktop and Web storage partitions:** Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Nimi Runtime storage partitions. Copy/paste equation rows (one per line) to move a graph across partitions or upstream Equation.io.
- **Offline state:** If your Nimi PC disconnects mid-session, AI Tutor and Nimi PC Worksheet actions report the disconnected state clearly without claiming a save succeeded; live graphing and local editing remain available at all times.

## Help and source

- Nimi adaptation repository: https://github.com/nimiplatform/equation.io
- Issue tracker and support: https://github.com/nimiplatform/equation.io/issues
- Upstream project (MIT): https://github.com/aantthony/equation.io
