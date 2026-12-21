import { describe, expect, it } from 'vitest';

import { imageRegistry, registryAuthConfig } from '../registry-auth.js';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const config = (auths: Record<string, unknown>, extra: Record<string, unknown> = {}) => () => JSON.stringify({ auths, ...extra });

describe('imageRegistry', () => {
    it('reads the registry host the way PHP dfmImageRegistry does', () => {
        expect(imageRegistry('ghcr.io/u/app:latest')).toBe('ghcr.io');
        expect(imageRegistry('Registry.Local:5000/team/app')).toBe('registry.local:5000');
        expect(imageRegistry('localhost/app')).toBe('localhost');
        expect(imageRegistry('linuxserver/plex:latest')).toBe('docker.io');
        expect(imageRegistry('nginx')).toBe('docker.io');
    });
});

describe('registryAuthConfig (issue #69)', () => {
    it('uses the ghcr.io login for a ghcr.io image', () => {
        expect(registryAuthConfig('ghcr.io/u/private-app:latest', config({ 'ghcr.io': { auth: b64('u:ghp_secret') } }))).toEqual({
            username: 'u',
            password: 'ghp_secret',
            serveraddress: 'ghcr.io',
        });
    });

    it('accepts an https-prefixed key and keeps a colon in the password', () => {
        expect(registryAuthConfig('ghcr.io/u/app', config({ 'https://ghcr.io': { auth: b64('u:pa:ss') } }))).toMatchObject({ password: 'pa:ss' });
    });

    it('maps Docker Hub images to the index key', () => {
        const read = config({ 'https://index.docker.io/v1/': { auth: b64('hub:tok') } });
        for (const image of ['linuxserver/plex:latest', 'nginx', 'docker.io/library/nginx:1']) {
            expect(registryAuthConfig(image, read)).toEqual({ username: 'hub', password: 'tok', serveraddress: 'https://index.docker.io/v1/' });
        }
    });

    it('passes an identity token through', () => {
        expect(registryAuthConfig('ghcr.io/u/app', config({ 'ghcr.io': { identitytoken: 'tok' } }))).toEqual({ identitytoken: 'tok', serveraddress: 'ghcr.io' });
    });

    it('sends nothing for another registry, a helper, a bad entry, or no config', () => {
        expect(registryAuthConfig('lscr.io/linuxserver/plex', config({ 'ghcr.io': { auth: b64('u:p') } }))).toBeUndefined();
        expect(registryAuthConfig('ghcr.io/u/app', config({}, { credsStore: 'desktop' }))).toBeUndefined();
        expect(registryAuthConfig('ghcr.io/u/app', config({ 'ghcr.io': { auth: '!!not base64!!' } }))).toBeUndefined();
        expect(registryAuthConfig('ghcr.io/u/app', config({ 'ghcr.io': { auth: b64('no-colon') } }))).toBeUndefined();
        expect(registryAuthConfig('ghcr.io/u/app', () => 'not json')).toBeUndefined();
        expect(
            registryAuthConfig('ghcr.io/u/app', () => {
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            })
        ).toBeUndefined();
    });
});
