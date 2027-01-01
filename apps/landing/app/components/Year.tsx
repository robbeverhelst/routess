"use client";

import { useEffect, useRef } from "react";

/**
 * The current year for the footer's ©. The server renders its own year (also what a visitor
 * without JS sees); after hydration the visitor's clock takes over, so a page cached or built
 * before New Year still shows the right year. Set on the DOM node, not through state: the first
 * client render already computes the visitor's year, so a state update would change nothing and
 * React would keep the server's text (suppressHydrationWarning hides that expected mismatch).
 */
export function Year() {
	const ref = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		if (ref.current) ref.current.textContent = String(new Date().getFullYear());
	}, []);
	return (
		<span ref={ref} data-year suppressHydrationWarning>
			{new Date().getFullYear()}
		</span>
	);
}
