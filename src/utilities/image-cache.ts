
// ============================================================================
// Persistent Image Cache
// ============================================================================
//
// The browser's HTTP cache is shared with everything else, including the
// stream's video segments, and it can drop images minutes after they were
// loaded. This keeps images in Cache Storage instead, where they stay until
// we remove them.

const CACHE_NAME = 'ffz-images';

/** How many images to keep. The oldest images are removed first. */
const MAX_IMAGES = 2500;

/**
 * The hosts we keep images from. Each host needs to allow cross-origin
 * requests, and to never change an image after publishing it.
 */
const HOSTS = [
	'cdn.7tv.app'
];

/**
 * How many images to download at once. This is limited so that, even on slow
 * connections, each download makes steady progress.
 */
const MAX_DOWNLOADS = 20;

/** Give up on a download when it receives nothing for this long. */
const STALL_TIMEOUT = 10_000;

/** How long to wait before each new attempt at a failed download. */
const RETRY_DELAYS = [500, 3000];

type WantedCallback = () => boolean;

type PendingImage = {
	promise: Promise<Blob | null | undefined>;
	wanted: WantedCallback[];
};

const pending: Map<string, PendingImage> = new Map;

const waiting: (() => void)[] = [];
let downloads = 0;

let cache_promise: Promise<Cache | null> | null = null;


async function openCache() {
	try {
		const cache = await window.caches.open(CACHE_NAME);
		trimCache(cache).catch(() => { /* We'll try again next time. */ });
		return cache;

	} catch(err) {
		// Storage might be unavailable, depending on the user's settings.
		return null;
	}
}

async function trimCache(cache: Cache) {
	// Keys are returned in the order they were added.
	const keys = await cache.keys();
	for(const key of keys.slice(0, Math.max(0, keys.length - MAX_IMAGES)))
		await cache.delete(key);
}

async function startDownload() {
	if ( downloads >= MAX_DOWNLOADS )
		await new Promise<void>(resolve => waiting.push(resolve));
	else
		downloads++;
}

function finishDownload() {
	// Hand our place directly to the next download, if there is one.
	const next = waiting.shift();
	if ( next )
		next();
	else
		downloads--;
}

/** Download an image. Throws if it's worth trying again. */
async function download(url: string) {
	const controller = new AbortController;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const onProgress = () => {
		clearTimeout(timer);
		timer = setTimeout(() => controller.abort(), STALL_TIMEOUT);
	};

	try {
		onProgress();

		// We're storing this ourselves, so keep it out of the HTTP cache.
		const response = await fetch(url, {
			cache: 'no-store',
			credentials: 'omit',
			signal: controller.signal
		});

		if ( response.status >= 500 || response.status === 429 )
			throw new Error(`Unexpected status: ${response.status}`);

		if ( ! response.ok || ! response.body )
			return null;

		const reader = response.body.getReader(),
			chunks: Uint8Array[] = [];

		while(true) {
			onProgress();
			const {done, value} = await reader.read();
			if ( done )
				break;
			chunks.push(value);
		}

		return new Blob(chunks, {type: response.headers.get('Content-Type') ?? ''});

	} finally {
		clearTimeout(timer);
	}
}

async function loadBlob(url: string, wanted: WantedCallback[]) {
	const cache = await (cache_promise ??= openCache());
	if ( ! cache )
		return null;

	// The host varies its responses by origin, but we always make the same
	// request so that doesn't matter.
	const cached = await cache.match(url, {ignoreVary: true});
	if ( cached )
		return cached.blob();

	for(let attempt = 0; ; attempt++) {
		await startDownload();

		try {
			// Don't hold up other images if nobody is looking at this anymore.
			if ( ! wanted.some(fn => fn()) )
				return undefined;

			const blob = await download(url);

			// Don't make the image wait for this, and still show it if this fails.
			if ( blob )
				cache.put(url, new Response(blob)).catch(() => { /* We might be out of space. */ });

			return blob;

		} catch(err) {
			if ( attempt >= RETRY_DELAYS.length )
				return null;

		} finally {
			finishDownload();
		}

		await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[attempt]));
	}
}


/** Whether or not we keep images from the provided URL's host. */
export function canCacheImage(url: string) {
	if ( ! window.caches )
		return false;

	try {
		return HOSTS.includes(new URL(url, location.href).host);
	} catch(err) {
		return false;
	}
}


/**
 * Pick the best image for the current display from a `srcset` that uses pixel
 * densities. This matches how Chromium picks: when the display is between two
 * densities, use whichever is closer.
 */
export function pickImage(src: string, srcset?: string | null) {
	const density = window.devicePixelRatio || 1,
		options = (srcset ?? '').split(/,\s+/)
			.map(entry => entry.trim().split(/\s+/))
			.map(([url, scale]) => ({url, scale: parseFloat(scale)}))
			.filter(entry => entry.url && entry.scale > 0)
			.sort((a, b) => a.scale - b.scale);

	for(let i = 0; i < options.length; i++) {
		const next = options[i + 1];
		if ( ! next || density <= Math.sqrt(options[i].scale * next.scale) )
			return options[i].url;
	}

	return src;
}


/**
 * Get an image from the cache, downloading and storing it if necessary.
 *
 * @param url The image's URL.
 * @param wanted Called before starting a download, to check that the image is
 * still wanted.
 * @returns An object URL that should be revoked once it's no longer needed,
 * `null` if the image should be loaded normally instead, or `undefined` if
 * the image was no longer wanted.
 */
export async function getCachedImage(url: string, wanted: WantedCallback) {
	url = new URL(url, location.href).toString();

	let entry = pending.get(url);
	if ( entry )
		entry.wanted.push(wanted);
	else {
		const callbacks = [wanted];
		entry = {
			wanted: callbacks,
			promise: loadBlob(url, callbacks)
				.catch(() => null)
				.finally(() => pending.delete(url))
		};
		pending.set(url, entry);
	}

	const blob = await entry.promise;
	return blob ? URL.createObjectURL(blob) : blob;
}


/** Remove an image from the cache, because it doesn't work. */
export async function removeCachedImage(url: string) {
	const cache = await cache_promise;
	await cache?.delete(new URL(url, location.href).toString(), {ignoreVary: true});
}
