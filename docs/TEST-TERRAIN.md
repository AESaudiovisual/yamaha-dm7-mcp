# Test terrain complet sur une DM7 / DM5

But : vérifier sur une vraie console tout ce que le serveur MCP sait faire. Jusqu'ici il n'a tourné que sur un simulateur.

## Avant de commencer

- Console **hors spectacle** (balance ou atelier), sans personne qui mixe dessus.
- Un ordinateur avec **Node.js 20 ou plus** et `git`, sur le même réseau que la console.
- L'IP « For Mixer Control » de la console (SETUP > NETWORK), en IP fixe. Exemple ci-dessous : `192.168.1.128`.
- Choisir sur la console **une voie d'entrée libre**, **un mix libre** et **un DCA libre** (exemple : voie 120, mix 48, DCA 24). Rien d'audible ne doit y passer.
- Baisser ou couper le système de diffusion par précaution.

## Installation (une fois)

```bash
git clone https://github.com/AESaudiovisual/yamaha-dm7-mcp.git
cd yamaha-dm7-mcp
npm install
npm run build
```

## Niveau 1 : lecture seule (2 à 3 minutes)

```bash
node scripts/full-test.mjs 192.168.1.128
```

Rien n'est modifié sur la console. Le script lit les voies, mix, matrices, DCA, envois, EQ, scènes, vu-mètres, puis vérifie que les sécurités refusent bien toute écriture.

À un moment il affiche :

```
>>> Pendant les 15 prochaines secondes : bouger un fader ET appuyer sur une touche [ON] de la console <<<
```

Le faire tout de suite : c'est le test du retour d'état.

## Niveau 2 : écriture sur la voie libre (3 à 4 minutes de plus)

```bash
node scripts/full-test.mjs 192.168.1.128 --write 120 --mix 48 --dca 24
```

Le script ne touche que la voie donnée (et son envoi vers le mix donné, son assignation au DCA donné). Il change le nom, la couleur, ON, le fader, le gain (±1 dB), le HPF, l'EQ, le pan, un envoi, le cue, fait un fondu de 4 secondes, puis **remet la voie exactement comme avant** et le dit.

Il pose 3 questions de contrôle visuel (répondre `o` ou `n`) :

1. La voie affiche « MCPTEST », en rouge, ON éteint, fader vers -20 dB ?
2. Le fader est-il monté de façon fluide jusqu'à -10 dB pendant le fondu ?
3. HPF à 120 Hz actif et bande 2 de l'EQ à 1 kHz / -6 dB ?

## Niveau 3 : options qui s'entendent ou se voient (facultatif)

À ajouter à la commande du niveau 2 :

| Option | Effet | Attention |
|---|---|---|
| `--mute 12` | Inverse le groupe de mute 12 puis le remet | Coupe ou ouvre tout ce qui est dans ce groupe pendant 1 seconde |
| `--monitor` | Inverse le dimmer du monitor A puis le remet | Le niveau d'écoute change un instant |
| `--scene` | Rappelle de nouveau la scène en cours | Recharge la scène : tout réglage non mémorisé est perdu |

## Test de cohabitation (facultatif, 2 minutes)

Laisser ouverts en même temps DM StageMix ou DM Editor, et Companion (module yamaha-rcp) s'il est utilisé, puis relancer le niveau 1. Noter si l'un des trois perd la connexion.

## Ce qu'il faut renvoyer

- Le fichier **`full-test-report.json`** créé dans le dossier (il contient aussi la capture brute du protocole).
- La version de firmware de la console et le modèle (DM7, DM7 Compact, DM5).
- Toute chose bizarre vue sur la console pendant le test.

Par mail à Max ou en pièce jointe d'une issue : https://github.com/AESaudiovisual/yamaha-dm7-mcp/issues

## Si ça se passe mal

- `Connexion impossible` : vérifier l'IP, le masque, le câble ; essayer `ping 192.168.1.128`.
- Le script s'arrête en plein niveau 2 : la voie libre peut rester avec les réglages de test (nom « MCPTEST » ou « BATCH »). Les valeurs d'origine sont dans `full-test-report.json`, rubrique `snapshot`. Relancer le script suffit souvent : il relit l'état, mais l'état « d'origine » sera alors celui laissé par le test.
- En cas de doute : `Ctrl+C`, et reprendre la main sur la surface. Le script n'envoie plus rien une fois arrêté.
