import { useEffect } from "react";

interface NovaIntroProps {
	onComplete: () => void;
	onExitStart: () => void;
}

// The parser starts the animation while the workspace initializes behind it.
export function NovaIntro({ onComplete, onExitStart }: NovaIntroProps) {
	useEffect(() => {
		const layer = document.getElementById("nova-preboot");
		if (!layer) {
			onComplete();
			return;
		}
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		let fallback: number | undefined;
		const finish = () => {
			layer.remove();
			onComplete();
		};
		const exit = () => {
			if (fallback !== undefined) return;
			layer.classList.add("nova-preboot-exiting");
			onExitStart();
			// A hidden WebView can drop transitionend.
			fallback = window.setTimeout(finish, reduced ? 200 : 650);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") exit();
		};
		const onFade = (event: TransitionEvent) => {
			if (event.target === layer && event.propertyName === "opacity") finish();
		};
		const animation = layer.querySelector(".launch-sky")?.getAnimations()[0];
		const elapsed = Number(animation?.currentTime ?? performance.now());
		const timer = window.setTimeout(exit, reduced ? 200 : Math.max(0, 3650 - elapsed));
		layer.addEventListener("click", exit);
		layer.addEventListener("transitionend", onFade);
		window.addEventListener("keydown", onKey);
		return () => {
			window.clearTimeout(timer);
			window.clearTimeout(fallback);
			layer.removeEventListener("click", exit);
			layer.removeEventListener("transitionend", onFade);
			window.removeEventListener("keydown", onKey);
		};
	}, [onComplete, onExitStart]);

	return null;
}
