import { CustomEditor, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/**
 * Pi does not re-export `EditorFactory` from the package root, so the factory
 * type is taken from the API that consumes it.
 */
type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

/**
 * Build the editor factory Pi installs for the session.
 *
 * When another editor factory is already installed via `getEditorComponent()`,
 * this wrapper builds that editor and replays persisted prompts into its history
 * instead of replacing it. Otherwise it constructs Pi's default `CustomEditor`
 * with `embedWorkingStatus: true` to match the built-in editor appearance.
 *
 * @param entries Stored prompts, oldest first.
 * @param previousFactory Previously registered editor factory, if any.
 */
export function createHistoryEditorFactory(
	entries: readonly string[],
	previousFactory?: EditorFactory,
): EditorFactory {
	return (tui, theme, keybindings) => {
		const editor = previousFactory
			? previousFactory(tui, theme, keybindings)
			: new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
		// Pi's `addToHistory` unshifts, so replaying oldest first leaves the most
		// recent prompt one Up press away.
		for (const entry of entries) editor.addToHistory?.(entry);
		return editor;
	};
}
