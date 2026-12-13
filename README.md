# Online Magyar 2.0

Nuvio- és Stremio-kiegészítő magyar filmekhez és sorozatokhoz. Az élő TV és az
IPTV-listák helyett a film- és sorozatkatalógusok érhetők el, a MédiaKlikk
visszanézhető archívumával együtt. A kiegészítő lejátszólinkeket keres, és nem
tárolja a filmeket.

## Telepítés

A repó könyvtárában futtasd:

```sh
docker compose up -d --build
```

- Beállítások: `http://127.0.0.1:17021/configure`
- Nuvio/Stremio manifest: `http://127.0.0.1:17021/manifest.json`

Másik helyi eszközről a Docker-gép hálózati IP-címét használd a `127.0.0.1`
helyén. Ennek a kiadásnak külön addonazonosítója és konfigurációs kötete van.

## NetMozi és Naruto-Kun

A `/configure` oldalon a saját fiókoddal léphetsz be. A **Csak ehhez a
linkhez** módban a mentés után kapott manifestlinket add hozzá a lejátszóban.
A **Minden linkhez (közös)** mód a konténer alapértelmezett fiókját állítja be.

Közös fiókhoz a `.env.example` fájlból saját `.env` fájlt is készíthetsz,
és kitöltheted a kívánt forrás felhasználónevét és jelszavát. A fájl és a
konténerben mentett munkamenetek helyben maradnak. A többi forrás saját
NetMozi- vagy Naruto-Kun-fiók nélkül is használható.

Az eredeti projekt [forrása](https://github.com/Player798xy/nuvio-magyar-http).
