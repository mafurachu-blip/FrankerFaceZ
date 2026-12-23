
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

/**
 * How many of those downloads are reserved for urgent images, so that they
 * don't have to wait for a lot of big images.
 */
const URGENT_DOWNLOADS = 6;

/** Give up on a download when it receives nothing for this long. */
const STALL_TIMEOUT = 6_000;

/** Give up on the browser's storage when it takes longer than this. */
const STORAGE_TIMEOUT = 3_000;

/** How long to wait before trying a failed download one more time. */
const RETRY_DELAY = 500;

/**
 * When this many downloads stall within the given time, our connection to the
 * host is most likely stuck. All our downloads share that connection, but
 * normal images don't, so stop downloading things ourselves for a while.
 */
const MAX_STALLS = 3;
const STALL_WINDOW = 10_000;
const STALL_COOLDOWN = 30_000;

type WantedCallback = () => boolean;

type PendingImage = {
	promise: Promise<Blob | null | undefined>;
	wanted: WantedCallback[];
	missing: boolean;
	onMissing: (() => void)[];
};

const pending: Map<string, PendingImage> = new Map;

/** How many images to keep ready to be displayed again without any delay. */
const MAX_RECENT = 100;

const recent: Map<string, string> = new Map;

type WaitingCallback = (ready: boolean) => void;

const waiting: WaitingCallback[] = [];
const waiting_urgent: WaitingCallback[] = [];
let downloads = 0;

let stalls: number[] = [];
let stuck_until = 0;

let cache_promise: Promise<Cache | null> | null = null;


async function openCache() {
	try {
		const cache = await withTimeout(window.caches.open(CACHE_NAME), STORAGE_TIMEOUT);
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

function withTimeout<T>(promise: Promise<T>, timeout: number) {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('Timed out')), timeout);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

const isStuck = () => performance.now() < stuck_until;

function onStall() {
	const now = performance.now();
	stalls = stalls.filter(time => now - time < STALL_WINDOW);
	stalls.push(now);

	if ( stalls.length >= MAX_STALLS ) {
		stalls = [];
		stuck_until = now + STALL_COOLDOWN;

		// Don't make anything wait for a connection that isn't working.
		for(const fn of [...waiting_urgent.splice(0), ...waiting.splice(0)])
			fn(false);
	}
}

function hasRoom(urgent: boolean) {
	return downloads < (urgent ? MAX_DOWNLOADS : MAX_DOWNLOADS - URGENT_DOWNLOADS);
}

/** Wait for our turn. Returns false if we shouldn't download anything. */
async function startDownload(urgent: boolean) {
	if ( isStuck() )
		return false;

	if ( ! hasRoom(urgent) )
		return new Promise<boolean>(resolve => (urgent ? waiting_urgent : waiting).push(resolve));

	downloads++;
	return true;
}

function finishDownload() {
	downloads--;

	const next = (hasRoom(true) && waiting_urgent.shift()) ||
		(hasRoom(false) && waiting.shift());

	if ( next ) {
		downloads++;
		next(true);
	}
}

/**
 * Check that we have all of an image. Browsers don't report an error when a
 * download ends early, and they display a partial animated image as nothing
 * at all, so we need to be sure before we keep one.
 */
async function isComplete(blob: Blob) {
	const read = async (start: number, length: number) =>
		new DataView(await blob.slice(start, start + length).arrayBuffer());
	const text = (view: DataView, offset: number) =>
		String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));

	const size = blob.size,
		header = await read(0, 12);

	if ( header.byteLength < 12 )
		return false;

	// WebP files start with their size.
	if ( text(header, 0) === 'RIFF' )
		return header.getUint32(4, true) + 8 <= size;

	// AVIF files are a list of boxes, each starting with its size.
	if ( text(header, 4) === 'ftyp' ) {
		let offset = 0;
		while(offset < size) {
			const box = await read(offset, 16);
			if ( box.byteLength < 8 )
				return false;

			let length = box.getUint32(0);
			if ( length === 0 )
				return true;
			if ( length === 1 )
				length = box.byteLength < 16 ? 0 : Number(box.getBigUint64(8));
			if ( length < 8 )
				return false;

			offset += length;
		}

		return offset === size;
	}

	// We don't know how to check anything else.
	return true;
}

/** Download an image. Throws if it's worth trying again. */
async function download(url: string) {
	const controller = new AbortController;
	let timer: ReturnType<typeof setTimeout> | undefined,
		stalled = false;

	const onProgress = () => {
		clearTimeout(timer);
		timer = setTimeout(() => {
			stalled = true;
			onStall();
			controller.abort();
		}, STALL_TIMEOUT);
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

		const blob = new Blob(chunks, {type: response.headers.get('Content-Type') ?? ''}),
			length = response.headers.has('Content-Encoding')
				? 0
				: Number(response.headers.get('Content-Length'));

		if ( blob.size < length || ! await isComplete(blob) )
			throw new Error('The download ended early');

		return blob;

	} catch(err) {
		// Trying again would most likely use the same connection.
		if ( stalled )
			return null;
		throw err;

	} finally {
		clearTimeout(timer);
	}
}

async function readCache(cache: Cache, url: string) {
	// The host varies its responses by origin, but we always make the same
	// request so that doesn't matter.
	const response = await cache.match(url, {ignoreVary: true}),
		blob = await response?.blob();

	if ( ! blob )
		return null;

	if ( await isComplete(blob) )
		return blob;

	await cache.delete(url, {ignoreVary: true});
	return null;
}

async function loadBlob(url: string, entry: PendingImage, urgent: boolean) {
	const cache = await (cache_promise ??= openCache());
	if ( ! cache )
		return null;

	const cached = await withTimeout(readCache(cache, url), STORAGE_TIMEOUT);
	if ( cached )
		return cached;

	entry.missing = true;
	for(const fn of entry.onMissing)
		fn();

	for(let attempt = 0; ; attempt++) {
		if ( ! await startDownload(urgent) )
			return null;

		try {
			// Don't hold up other images if nobody is looking at this anymore.
			if ( ! entry.wanted.some(fn => fn()) )
				return undefined;

			const blob = await download(url);

			// Don't make the image wait for this, and still show it if this fails.
			if ( blob )
				cache.put(url, new Response(blob)).catch(() => { /* We might be out of space. */ });

			return blob;

		} catch(err) {
			if ( attempt > 0 )
				return null;

		} finally {
			finishDownload();
		}

		await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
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
	return pickSource(src, srcset).url;
}

/** Does the same as {@link pickImage}, but also returns the pixel density. */
export function pickSource(src: string, srcset?: string | null) {
	const density = window.devicePixelRatio || 1,
		options = (srcset ?? '').split(/,\s+/)
			.map(entry => entry.trim().split(/\s+/))
			.map(([url, scale]) => ({url, scale: parseFloat(scale)}))
			.filter(entry => entry.url && entry.scale > 0)
			.sort((a, b) => a.scale - b.scale);

	for(let i = 0; i < options.length; i++) {
		const next = options[i + 1];
		if ( ! next || density <= Math.sqrt(options[i].scale * next.scale) )
			return options[i];
	}

	return {url: src, scale: 1};
}

/**
 * Get an image from the cache, downloading and storing it if necessary.
 *
 * @param url The image's URL.
 * @param wanted Called before starting a download, to check that the image is
 * still wanted.
 * @param onMissing Called if the image isn't in the cache and needs to be
 * downloaded.
 * @param urgent Whether to download this before images that aren't urgent.
 * @returns An object URL that should be revoked once it's no longer needed,
 * `null` if the image should be loaded normally instead, or `undefined` if
 * the image was no longer wanted.
 */
export async function getCachedImage(
	url: string,
	wanted: WantedCallback,
	onMissing: () => void,
	urgent: boolean = false
) {
	url = new URL(url, location.href).toString();

	let entry = pending.get(url);
	if ( entry ) {
		entry.wanted.push(wanted);
		if ( entry.missing )
			onMissing();
		else
			entry.onMissing.push(onMissing);

	} else {
		entry = {
			wanted: [wanted],
			missing: false,
			onMissing: [onMissing]
		} as unknown as PendingImage;

		entry.promise = loadBlob(url, entry, urgent)
			.catch(() => null)
			.finally(() => pending.delete(url));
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

/** Get the object URL of an image from {@link keepRecentImage}, if there is one. */
export function getRecentImage(url: string) {
	const image = recent.get(url);
	if ( ! image )
		return null;

	// Move it to the end, so we keep it for longer.
	recent.delete(url);
	recent.set(url, image);
	return image;
}

/**
 * Keep an object URL from {@link getCachedImage} around, so that the image can
 * be displayed again right away. This takes care of revoking it.
 *
 * @returns The object URL to use for the image.
 */
export function keepRecentImage(url: string, image: string) {
	const existing = getRecentImage(url);
	if ( existing ) {
		if ( existing !== image )
			URL.revokeObjectURL(image);
		return existing;
	}

	recent.set(url, image);
	for(const [key, value] of recent) {
		if ( recent.size <= MAX_RECENT )
			break;

		recent.delete(key);
		URL.revokeObjectURL(value);
	}

	return image;
}

/** Forget about an object URL from {@link keepRecentImage}. */
export function forgetRecentImage(url: string) {
	const image = recent.get(url);
	if ( image ) {
		recent.delete(url);
		URL.revokeObjectURL(image);
	}
}
