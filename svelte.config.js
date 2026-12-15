import adapter from '@sveltejs/adapter-node';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		adapter: adapter(),
		serviceWorker: { register: process.env.VITE_MYTHENGINE_VPS !== '1' }
	}
};

export default config;
