import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProfanity } from './profanity';

describe('checkProfanity', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('flags a listed word and names it', () => {
    expect(checkProfanity('well fuck you then')).toEqual({ isProfanity: true, flaggedFor: 'fuck' });
  });

  it('catches l33t and look-alike spellings', () => {
    expect(checkProfanity('sh1t').isProfanity).toBe(true);
    expect(checkProfanity('b!tch').isProfanity).toBe(true);
    expect(checkProfanity('fuuuuck').isProfanity).toBe(true);
  });

  it('leaves ordinary words that contain a listed one alone', () => {
    expect(checkProfanity('Scunthorpe is a town').isProfanity).toBe(false);
    expect(checkProfanity('the assessment is due').isProfanity).toBe(false);
    expect(checkProfanity('hello there').isProfanity).toBe(false);
  });

  // The whole point of the rewrite: the text must not leave the browser to
  // be checked. It used to be POSTed to vector.profanity.dev.
  it('never touches the network', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    checkProfanity('fuck');
    checkProfanity('hello');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
