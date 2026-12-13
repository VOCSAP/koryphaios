# Runbook : valider l'appairage companion v2 sur un téléphone

## Objet

Prouver sur appareil ce qu'aucun test local ne prouve : la WebView présente la
clé appareil en TLS mutuel (GET du bundle et WebSocket) face à un vrai serveur
companion, et le parcours d'appairage tient d'un bout à l'autre.

## Préalables

- Accord de l'opérateur pour installer l'application sur son téléphone.
- APK construite depuis la branche à valider (`BUILDING.md` §5). Sur un
  checkout partagé, construire dans une copie jetable et non dans
  `desktop/mobile-shell/android/`.
- Deck construit depuis la même branche, serveur companion démarré depuis son
  dialogue Companion. Le journal du Deck est la preuve côté serveur.
- Téléphone et Deck sur le même réseau (Wi-Fi, ou Tailscale). Le serveur
  écoute sur un port choisi à chaque démarrage : le pare-feu de l'hôte doit
  laisser passer le programme, pas un port fixe.
- Installer par `adb install -r`. Si Android répond
  `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, s'arrêter : désinstaller efface aussi
  l'appairage des approbations, c'est à l'opérateur d'en décider.

## Règle sur les fichiers du téléphone

`shared_prefs/CapacitorStorage.xml` contient le jeton des approbations : ne
jamais l'afficher ni le copier. On n'en lit que des comptages (`grep -c`). Ne
pas lire non plus le fichier des admissions.

## Cas

Noter pour chacun le résultat, la ligne de journal du Deck et, en cas d'échec,
le code affiché par l'application ou la ligne `logcat` au tag `parastates`.

### 0. Sonde bloquante : la WebView avec la clé appareil

Appairer, puis **Open**. Attendu : le Deck s'affiche, le journal montre
`companion: device resumed from <adresse>` et aucun
`companion: upgrade refused`. Si ce cas échoue, ne pas continuer.

### 1. Mise à jour depuis l'appairage par URL

Partir d'un téléphone qui a un Deck enregistré par l'ancienne application, puis
installer la nouvelle par-dessus. Attendu : une notice annonce le nombre de
Decks retirés, l'onglet Approvals reste appairé, et la commande suivante rend
`0` :

```bash
adb shell "run-as io.koryphaios.parastates grep -c -E 'companion\.(hosts|selected|lastcred|lastpin)' shared_prefs/CapacitorStorage.xml"
```

Relancer l'application : la notice ne revient pas.

### 2. Tuer l'application, rouvrir sans scan

Après le cas 0, fermer l'application depuis les applis récentes, la relancer,
**Open**. Attendu : le Deck s'affiche sans nouveau code.

### 3. Redémarrer le serveur companion

Arrêter puis redémarrer le serveur sans quitter Kory. **Open** sur l'ancienne
entrée : la page ne doit pas donner accès au Deck. Scanner le nouveau code.
Attendu : la même entrée est mise à jour, sans doublon.

### 4. Révocation au Deck

Deck affiché sur le téléphone, révoquer l'appareil depuis le dialogue
Companion. Attendu : la session s'arrête, et un rechargement ne montre que la
page explicative.

### 5. Code hostile et mauvais pin

- Scanner un code dont l'origine est publique ou un nom d'hôte. Attendu : refus
  annoncé, aucun écran d'appairage.
- Scanner le code du Deck avec une empreinte de certificat modifiée. Attendu :
  `server-pin`, et aucune demande d'enrôlement au journal.

### 6. Reset de la clé

**Reset this phone's key**, confirmer. Attendu : la liste est vide. Appairer de
nouveau le même Deck au même host:port : l'empreinte affichée est différente, et
**Open** fonctionne (la WebView ne rejoue pas l'ancienne clé).

### 7. Notification vers le Courrier

Provoquer une demande d'approbation, toucher la notification. Attendu : le Deck
sélectionné s'ouvre sur la demande.

### 8. Activité détruite pendant l'appairage

Dans les options développeur, activer « Ne pas conserver les activités », puis
appairer. Noter ce que voit le téléphone et ce que voit le Deck. Attendu au
pire : le Deck admet l'appareil et le téléphone n'affiche pas d'entrée ; un
nouveau code permet de recommencer. Désactiver l'option après le cas.

## Nettoyage

- Au Deck : révoquer les appareils de test, puis arrêter le serveur companion.
- Au téléphone : **Forget** sur les Decks de test et options développeur
  remises en l'état.
- Supprimer la copie jetable qui a servi à construire l'APK.
