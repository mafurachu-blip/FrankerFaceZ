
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

const pending: Map<string, Promise<Blob | null>> = new Map;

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

async function loadBlob(url: string) {
	const cache = await (cache_promise ??= openCache());
	if ( ! cache )
		return null;

	// The host varies its responses by origin, but we always make the same
	// request so that doesn't matter.
	const cached = await cache.match(url, {ignoreVary: true});
	if ( cached )
		return cached.blob();

	// We're storing this ourselves, so keep it out of the HTTP cache.
	const response = await fetch(url, {
		cache: 'no-store',
		credentials: 'omit'
	});

	if ( ! response.ok )
		return null;

	const copy = response.clone(),
		blob = await response.blob();

	// Don't make the image wait for this, and still show it if this fails.
	cache.put(url, copy).catch(() => { /* We might be out of space. */ });

	return blob;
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
 * @returns An object URL that should be revoked once it's no longer needed,
 * or `null` if the image should be loaded normally instead.
 */
export async function getCachedImage(url: string) {
	url = new URL(url, location.href).toString();

	let promise = pending.get(url);
	if ( ! promise ) {
		promise = loadBlob(url)
			.catch(() => null)
			.finally(() => pending.delete(url));
		pending.set(url, promise);
	}

	const blob = await promise;
	return blob ? URL.createObjectURL(blob) : null;
}


/** Remove an image from the cache, because it doesn't work. */
export async function removeCachedImage(url: string) {
	const cache = await cache_promise;
	await cache?.delete(new URL(url, location.href).toString(), {ignoreVary: true});
}
