import { describe, expect, it } from 'vitest';
import { PATCH } from './+server';

const send = async (dataURI: string[]) => {
  const request = new Request('http://localhost/api/pgp', {
    method: 'PATCH',
    body: JSON.stringify({
      message: '',
      imageData: { dataURI },
      r: 'senderRid123',
      p: 'ownerRid1234'
    })
  });
  return (await PATCH({ request } as Parameters<typeof PATCH>[0])).json();
};

describe('PATCH /api/pgp images', () => {
  it('refuses an image that was not encrypted', async () => {
    const res = await send(['data:image/jpeg;base64,', '/9j/4AAQSkZJRg==']);
    expect(res).toEqual({ status: 400, body: 'Images must be encrypted' });
  });
});