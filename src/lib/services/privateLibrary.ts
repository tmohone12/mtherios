/** Hosted builds use one HTTPS origin per library. Offline application shells stay local-only. */
export const privateLibrary = import.meta.env.VITE_MYTHENGINE_VPS === '1';

export function watchPrivateSession() {
	if (!privateLibrary) return () => {};
	sessionStorage.removeItem('mythengine-invite');
	let checking = false;
	const check = async () => {
		if (checking || document.hidden) return;
		checking = true;
		try {
			const response = await fetch('/_session/check', { cache: 'no-store' });
			if (response.status === 401) location.replace('/_session/login');
		} catch {
			// A connectivity problem does not sign a person out.
		} finally {
			checking = false;
		}
	};
	const timer = window.setInterval(check, 60_000);
	window.addEventListener('pageshow', check);
	window.addEventListener('focus', check);
	document.addEventListener('visibilitychange', check);
	return () => {
		clearInterval(timer);
		window.removeEventListener('pageshow', check);
		window.removeEventListener('focus', check);
		document.removeEventListener('visibilitychange', check);
	};
}

export function signOut() {
	// Submit a same-origin navigation so the browser processes Clear-Site-Data before showing login.
	const form = document.createElement('form');
	form.method = 'post';
	form.action = '/_session/logout';
	document.body.appendChild(form);
	form.submit();
}
