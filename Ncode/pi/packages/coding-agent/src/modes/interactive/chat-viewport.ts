import {
	BackgroundFill,
	type Component,
	ScrollView,
	type ScrollViewScrollbar,
	type StackChild,
	VStack,
} from "@earendil-works/pi-tui";

export interface ChatViewportOptions {
	readonly document: Component;
	/** Optional background painter applied across the transcript area. */
	readonly documentBg?: (text: string) => string;
	readonly pendingMessages: Component;
	readonly status: Component;
	readonly editor: Component;
	readonly footer: Component;
	readonly widgetsTop?: Component;
	readonly topVisible?: () => boolean;
	readonly widgetsBottom?: Component;
	readonly bottomVisible?: () => boolean;
	readonly widgetsAbove?: Component;
	readonly widgetsBelow?: Component;
	readonly scrollbar?: ScrollViewScrollbar;
	readonly scrollbarTrackStyle?: (text: string) => string;
	readonly scrollbarThumbStyle?: (text: string) => string;
}

export interface ChatViewport {
	readonly root: Component;
	readonly transcript: ScrollView;
}

/** Shared fullscreen transcript and fixed input-dock layout. */
export function createChatViewport(options: ChatViewportOptions): ChatViewport {
	const document =
		options.documentBg === undefined ? options.document : new BackgroundFill(options.document, options.documentBg);
	const transcript = new ScrollView(document, {
		follow: "end",
		primary: true,
		overscroll: "chain",
		scrollbar: options.scrollbar ?? "auto",
		...(options.documentBg === undefined ? {} : { background: options.documentBg }),
		...(options.scrollbarTrackStyle === undefined ? {} : { scrollbarTrackStyle: options.scrollbarTrackStyle }),
		...(options.scrollbarThumbStyle === undefined ? {} : { scrollbarThumbStyle: options.scrollbarThumbStyle }),
	});
	const dock = new VStack([
		{ component: options.pendingMessages, shrink: 1, minSize: 0 },
		{ component: options.status, shrink: 1, minSize: 0 },
		...(options.widgetsAbove === undefined ? [] : [{ component: options.widgetsAbove, shrink: 1, minSize: 0 }]),
		{ component: options.editor, shrink: 1, minSize: 3 },
		...(options.widgetsBelow === undefined ? [] : [{ component: options.widgetsBelow, shrink: 1, minSize: 0 }]),
		{ component: options.footer, shrink: 1, minSize: 0 },
	]);
	const topEntries: StackChild[] =
		options.widgetsTop === undefined
			? []
			: [
					{
						component: options.widgetsTop,
						basis: "auto",
						grow: 0,
						shrink: 1,
						minSize: 0,
						visible: () => options.topVisible?.() ?? true,
					},
				];
	const bottomEntries: StackChild[] =
		options.widgetsBottom === undefined
			? []
			: [
					{
						component: options.widgetsBottom,
						basis: 0,
						grow: 2,
						shrink: 1,
						minSize: 3,
						visible: () => options.bottomVisible?.() ?? true,
					},
				];
	return {
		transcript,
		root: new VStack([
			...topEntries,
			{ component: transcript, basis: 0, grow: 3, shrink: 1, minSize: 1 },
			...bottomEntries,
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]),
	};
}
