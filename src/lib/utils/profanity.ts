import { RegExpMatcher, englishDataset, englishRecommendedTransformers } from 'obscenity';
import { apiUrl } from '$lib/api';

export interface ProfanityVerdict {
  isProfanity: boolean;
  /** The listed word the text matched, for the error the sender sees. */
  flaggedFor?: string;
}

/**
 * Whether this room allows profanity. The flag is named for what it permits:
 * `profanityEnabled: true` means "don't bother checking".
 *
 * Honor-system by construction — the server only ever holds ciphertext, so it
 * can't enforce this; a modified client skips the check trivially. Fails
 * closed (checks) if the setting can't be read.
 */
export const fetchProfanityAllowed = async (rid: string): Promise<boolean> => {
  const response = await fetch(apiUrl(`/api/profanity?rid=${encodeURIComponent(rid)}`));
  const re = await response.json();

  if (re.status !== 200) {
    console.error('Failed to fetch profanity setting:', re.body);
    return false;
  }
  return !!re.body.profanityEnabled;
};

// Built on first use, not at import: compiling the dataset into regexes is the
// only expensive part, and most page loads never send anything.
let matcher: RegExpMatcher | undefined;

/**
 * Checks typed text against a word list, entirely in this browser.
 *
 * This used to POST the text to vector.profanity.dev and read back a score,
 * which meant every message to a room with the filter switched on left the
 * sender's browser in plaintext, to a third party, before it was encrypted.
 * That quietly broke the end-to-end promise for every room that opted in to
 * protection. A local list catches less (no semantic scoring, English only, and
 * spaced-out letters slip through) but nothing a sender types goes anywhere
 * now, and the filter was only ever a courtesy a modified client can skip.
 *
 * The recommended transformers are what catch l33t and look-alike spellings
 * (`sh1t`, `b!tch`, stretched letters); the dataset's own whitelist keeps
 * `Scunthorpe` and `assessment` out of it.
 */
export const checkProfanity = (message: string): ProfanityVerdict => {
  matcher ??= new RegExpMatcher({ ...englishDataset.build(), ...englishRecommendedTransformers });
  const [first] = matcher.getAllMatches(message, true);
  if (!first) return { isProfanity: false };
  return {
    isProfanity: true,
    flaggedFor: englishDataset.getPayloadWithPhraseMetadata(first).phraseMetadata?.originalWord
  };
};
