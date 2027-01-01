<script module lang="ts">
  import { apiUrl } from '$lib/api';
  import { isArmoredMessage, sniffImageMime } from '$lib/utils/imageAttachment';

  type Decrypt = (
    armored: string,
    authorRid: string,
    opts?: { unsigned?: boolean }
  ) => Promise<Uint8Array | null>;

  type Loaded =
    | { ok: true; src: string; mime: string }
    // `unverified`: it decrypted to something we won't draw, or its signature
    // didn't match the claimed sender. Same spoof rule text and voice follow.
    | { ok: false; reason: 'unavailable' | 'unverified' };

  // One fetch (and one decrypt) per image for the whole page. The inbox row
  // and the save-as-image dialog both draw the same picture. Only ever written
  // from an effect, which never runs during SSR, so this map cannot carry
  // anything between two server requests. The blob URLs it holds live as long
  // as the page, the same lifetime the data URIs it used to hold had.
  const cache = new Map<string, Promise<Loaded>>();

  async function fetchImage(id: string, authorRid: string, decrypt?: Decrypt): Promise<Loaded> {
    try {
      const response = await fetch(apiUrl(`/api/images?id=${encodeURIComponent(id)}`));
      const resp = await response.json();
      // Every response here is `{ status, body }`, never `{ error, message }`.
      if (resp.status !== 200) {
        console.error('Failed to fetch image:', resp.body);
        return { ok: false, reason: 'unavailable' };
      }
      const stored = (resp.body?.dataURI ?? []).join('');

      if (isArmoredMessage(stored)) {
        if (!decrypt) return { ok: false, reason: 'unavailable' };
        // An image from before they were signed, encrypted since by the server.
        // There is no signature to check, same as the plain ones below.
        const bytes = await decrypt(stored, authorRid, { unsigned: !!resp.body.convertedAt });
        if (!bytes) return { ok: false, reason: 'unverified' };
        // Typed from the bytes, never from a label the sender chose, and
        // raster only: a blob URL of an SVG or HTML page would open in this
        // origin, with the room's private key sitting in localStorage.
        const mime = sniffImageMime(bytes);
        if (!mime) {
          console.error('Refusing decrypted image that is not a raster format');
          return { ok: false, reason: 'unverified' };
        }
        return {
          ok: true,
          src: URL.createObjectURL(new Blob([bytes.slice()], { type: mime })),
          mime
        };
      }

      // Sent before images were encrypted: a plain data URI, unsigned, so
      // there's nothing to verify. A modified client could store any string
      // here, and an http(s) URL would make the room owner's browser fetch it,
      // handing their IP to whoever sent it, so only inline image data is drawn.
      if (!stored.startsWith('data:image/')) {
        console.error('Refusing image that is not an inline data URI');
        return { ok: false, reason: 'unavailable' };
      }
      return { ok: true, src: stored, mime: stored.slice(5, stored.indexOf(';')).toLowerCase() };
    } catch (error) {
      console.error('Failed to fetch image:', error);
      return { ok: false, reason: 'unavailable' };
    }
  }

  function loadImage(id: string, authorRid: string, decrypt?: Decrypt): Promise<Loaded> {
    // Keyed on the claimed author too, not the id alone. A verified result
    // is only true for the sender it was verified against: two messages
    // pointing at one Image doc (which only a database writer could arrange)
    // would otherwise let the second borrow the first one's signature check.
    const key = `${id}:${authorRid}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = fetchImage(id, authorRid, decrypt);
      cache.set(key, pending);
      // A failure is not remembered, so the next mount gets a fresh try.
      pending.then((loaded) => {
        if (!loaded.ok) cache.delete(key);
      });
    }
    return pending;
  }

  // What "Save photo" will write to disk. SVG is left out on purpose: a saved
  // .svg opened from the downloads folder runs its scripts, and the sender
  // chose those bytes. Drawing one in an <img> stays harmless, so it still
  // displays, it just has no save button.
  const SAVEABLE: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif'
  };
</script>

<script lang="ts">
  import Spinner from 'phosphor-svelte/lib/Spinner';
  import ImageBroken from 'phosphor-svelte/lib/ImageBroken';
  import DownloadSimple from 'phosphor-svelte/lib/DownloadSimple';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    imageId: string;
    /** The rid that claims to have sent it; the signature must match its key. */
    authorRid: string;
    /** The inbox's shared decrypt-and-verify, the one voice notes use. */
    decryptAttachment?: Decrypt;
    /** Tap to open the full view. Off inside the save-as-image capture. */
    interactive?: boolean;
  }

  let { imageId, authorRid, decryptAttachment, interactive = true }: Props = $props();

  let src = $state<string | null>(null);
  let mime = $state('');
  let failed = $state<'unavailable' | 'unverified' | null>(null);
  let saveState = $state<'idle' | 'error'>('idle');

  $effect(() => {
    const id = imageId;
    let live = true;
    src = null;
    failed = null;
    loadImage(id, authorRid, decryptAttachment).then((loaded) => {
      if (!live) return;
      if (loaded.ok) {
        src = loaded.src;
        mime = loaded.mime;
      } else {
        failed = loaded.reason;
      }
    });
    return () => {
      live = false;
    };
  });

  const ext = $derived(src ? SAVEABLE[mime] : undefined);

  // A Blob URL, not the data URI itself: Android Chrome quietly refuses to
  // download a data: link once it runs to a few megabytes, which a phone photo
  // does.
  const savePhoto = async () => {
    if (!src || !ext) return;
    try {
      const blob = await (await fetch(src)).blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `sma-image-${imageId}.${ext}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (error) {
      console.error('Failed to save image:', error);
      saveState = 'error';
      setTimeout(() => (saveState = 'idle'), 2000);
    }
  };
</script>

<!-- Width comes from the card, height from the picture, up to a cap. A tall
     screenshot stops at the cap and is letterboxed on the column colour rather
     than cropped, because a meme's punchline is usually at the bottom.

     The cap is a share of the screen, not a fixed size. At 28rem a 16:9 photo
     in the 828px desktop column came up 18px short and sat between two thin
     bands, which reads as a layout bug. At 70svh landscape photos fill the
     width and only something clearly tall gets bands, which reads as meant. -->
{#snippet picture()}
  <img
    {src}
    alt="Attached to this message"
    class="block max-h-[70svh] w-full object-contain"
  />
{/snippet}

{#if src}
  {#if interactive}
    <Dialog.Root>
      <Dialog.Trigger
        class="bg-background block w-full cursor-zoom-in transition-opacity hover:opacity-90"
        aria-label="Open image"
      >
        {@render picture()}
      </Dialog.Trigger>
      <Dialog.Content class="max-h-[calc(100dvh-2rem)] sm:max-w-3xl">
        <Dialog.Header>
          <Dialog.Title>Image</Dialog.Title>
        </Dialog.Header>
        <img {src} alt="Attached to this message" class="bg-muted max-h-[70dvh] w-full object-contain" />
        {#if ext}
          <Dialog.Footer>
            <Button onclick={savePhoto}>
              <DownloadSimple size={18} />
              {saveState === 'error' ? 'Could not save' : 'Save photo'}
            </Button>
          </Dialog.Footer>
        {/if}
      </Dialog.Content>
    </Dialog.Root>
  {:else}
    <div class="bg-background w-full">{@render picture()}</div>
  {/if}
{:else if failed}
  <div class="bg-background text-muted-foreground flex w-full items-center gap-2 p-3 text-sm">
    <ImageBroken size={18} />
    {failed === 'unverified'
      ? "This image's signature didn't match its sender, so it isn't shown."
      : 'This image could not be loaded.'}
  </div>
{:else}
  <!-- data-image-pending is what the save-as-image capture waits on. Without
       it there is no <img> in the DOM yet, so a capture would find nothing to
       wait for and export this placeholder instead of the picture. -->
  <div
    data-image-pending
    class="bg-background text-muted-foreground flex aspect-[4/3] max-h-[70svh] w-full items-center justify-center"
  >
    <Spinner class="animate-spin" size={20} />
  </div>
{/if}
