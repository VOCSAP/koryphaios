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
- Téléphone et Deck sur le même réseau Wi-Fi pour appairer. Les cas 15 à 20
  demandent en plus un VPN (Tailscale ou autre) sur le PC et sur le téléphone,
  et l'interface VPN choisie dans le dialogue Companion avant Start. Le serveur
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

Au passage, contrôler la liste : nom du projet en titre, machine et adresse
dessous. Lancer le Deck depuis un dossier au nom accentué (par exemple
`Été-démo`) : le QR doit se lire et les accents arriver intacts. S'ils sont
abîmés, noter ce que le téléphone affiche. Recommencer avec un dossier au nom
long et sans espace (32 caractères) : le titre se coupe par des points de
suspension, **Open** et **Forget** restent lisibles.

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

## Cas qui demandent une préparation

Suivre les traces du téléphone avec `adb logcat -s parastates`.

Les cas 10, 11 et 13 utilisent un **Deck d'essai** : un serveur jetable, sur
l'IP privée du poste, qui reprend `companion-tls.ts` et `companion-pairing.ts`,
affiche son propre code QR et confirme lui-même la clé du téléphone. Il a son
propre certificat : ne jamais copier la clé TLS du vrai Deck.

### 9. Clé appareil incompatible

**Non exécutable tant que l'outillage n'est pas livré** : il manque la variante
d'APK dont la clé n'autorise que `DIGEST_SHA256`.

- Préparation : désinstaller n'est pas nécessaire. Construire une APK jetable
  dont la clé n'autorise que `DIGEST_SHA256`, l'installer après un reset de la
  clé, scanner un code (la clé est alors créée), puis installer l'APK à valider
  par-dessus avec `adb install -r`.
- Geste : scanner un code du Deck.
- Attendu à l'écran : « This phone's key cannot be used. Reset it below, then
  pair each Deck again. » `logcat` : `companion device key unreadable`. Journal
  du Deck : aucun `companion: enrolment requested`.
- Geste : **Reset this phone's key**, **Delete the key**, scanner de nouveau.
- Attendu : l'appairage aboutit, journal `companion: enrolment requested`.

### 10. Certificat accepté par le magasin du système

**Non exécutable tant que l'outillage n'est pas livré** : il manque le Deck
d'essai, la variante d'APK qui fait confiance aux autorités de l'utilisateur et
l'autorité d'essai.

- Préparation : appairer avec le Deck d'essai. Construire une APK jetable dont la
  configuration réseau (`debug-overrides`) fait confiance aux autorités de
  l'utilisateur, installer sur le téléphone une autorité d'essai, puis relancer
  le Deck d'essai sur le même port avec un certificat signé par elle. Une
  autorité publique ne signe pas une IP privée : il n'y a pas d'autre moyen.
- Geste : **Open**.
- Attendu à l'écran : le viewer se ferme, rien du Deck n'est resté affiché.
  `logcat` : `viewer page started, pinned=false` puis
  `companion Deck not verified against its pin, viewer closed`. Côté Deck
  d'essai : aucune connexion WebSocket et aucun `hello`.
- Nettoyage : retirer l'autorité d'essai du téléphone.

### 11. Clé non présentée à un autre port

**Non exécutable tant que l'outillage n'est pas livré** : il manque le Deck
d'essai et son second serveur.

- Préparation : le Deck d'essai sert une page qui charge une ressource sur un
  second port de la même IP ; un second serveur y demande un certificat client et
  journalise ce qu'il reçoit. Si la page ne peut pas le faire, lancer la requête
  depuis `chrome://inspect` (disponible sur une APK de débogage, à vérifier).
- Geste : appairer avec le Deck d'essai, **Open**.
- Attendu : le premier serveur reçoit la clé du téléphone, le second ne reçoit
  aucun certificat client.

### 12. Les seize groupes et le numéro

- Préparation : le Deck et l'APK viennent du même build. Un APK qui n'affiche
  pas de numéro ne peut pas être confirmé.
- Geste : scanner un code du Deck et comparer, avant de taper quoi que ce soit,
  les seize groupes du téléphone avec ceux de la demande affichée par le Deck.
  Taper d'abord un numéro faux, puis celui affiché en haut du téléphone. Une fois
  appairé, révoquer le téléphone et recommencer.
- Attendu à l'écran : les seize groupes sont identiques, dans le même ordre et
  sans numérotation ; le Deck n'affiche le numéro nulle part ; avec le numéro
  faux, **Confirmer ce téléphone** reste inactif ; avec le bon, l'appairage
  aboutit ; le second appairage affiche un autre numéro.
- Avec TalkBack, le numéro est lu chiffre par chiffre.

### 13. Certificat changé après l'appairage

**Non exécutable tant que l'outillage n'est pas livré** : il manque le Deck
d'essai.

- Préparation : appairer avec le Deck d'essai, puis le relancer sur le même port
  avec un autre certificat autosigné.
- Geste : **Open**.
- Attendu à l'écran : le viewer se ferme avec « This connection could not be
  verified as your Deck. ». `logcat` :
  `viewer certificate error <n>, pinned before=false` puis
  `companion Deck not verified against its pin, viewer closed`. Avec un Deck à
  deux adresses, aucune autre n'est essayée.

### 14. Deux Decks, le bon s'ouvre

- Préparation : deux Kory lancés depuis deux projets, serveur companion démarré
  dans chacun, les deux appairés.
- Geste : **Open** sur la première entrée, revenir, **Open** sur la seconde.
- Attendu à l'écran : chaque entrée porte le nom de son projet et ouvre le Deck
  correspondant. Journal : `companion: device resumed from <adresse>` seulement
  chez le Deck ouvert.

### 15. Code à deux adresses, Open en Wi-Fi

- Préparation : VPN actif sur le PC et le téléphone, Wi-Fi et interface VPN
  choisis dans le dialogue Companion, puis Start.
- Geste : scanner le code, confirmer, **Open** en Wi-Fi.
- Attendu à l'écran : le code se lit, une seule entrée, le Deck s'affiche.
  Journal : `companion: device resumed from <adresse Wi-Fi du téléphone>`.
  `logcat` : aucun `viewer load error`.

### 16. Même run en 4G par le VPN

- Préparation : cas 15, sans redémarrer le serveur.
- Geste : couper le Wi-Fi, VPN actif, **Open**.
- Attendu à l'écran : le Deck s'affiche sans nouveau scan, après environ trois
  secondes. Journal : `companion: device resumed from <adresse VPN du
  téléphone>`.

### 17. VPN coupé puis rétabli, puis nouvelle adresse du PC

- Geste : en 4G, couper le VPN, **Open**.
- Attendu à l'écran : « This Deck could not be reached. », retour à la liste.
  `logcat` : `companion viewer closed: unreachable`.
- Geste : rétablir le VPN à la même adresse, **Open**.
- Attendu : le Deck s'affiche sans nouveau code.
- Geste : changer l'adresse Wi-Fi du PC sans redémarrer le serveur, puis, VPN
  actif, **Open** en Wi-Fi.
- Attendu : le Deck s'affiche par l'adresse VPN. La nouvelle adresse Wi-Fi n'est
  servie qu'après Start et un nouveau code, dont le scan met à jour la même
  entrée.

### 18. Faux certificat sur la première adresse

**Non exécutable tant que l'outillage n'est pas livré** : il manque le Deck
d'essai.

- Préparation : appairer avec le Deck d'essai à deux adresses, puis le relancer
  avec, sur la première adresse au même port, un autre certificat autosigné.
- Geste : **Open**.
- Attendu à l'écran : « This connection could not be verified as your Deck. ».
  Côté Deck d'essai, aucune connexion sur la seconde adresse.

### 19. Révocation pendant une connexion VPN

- Préparation : cas 16, Deck affiché en 4G.
- Geste : révoquer l'appareil depuis le dialogue Companion, puis revenir à la
  liste et **Open**.
- Attendu à l'écran : la session s'arrête ; la réouverture ne montre que la page
  explicative.

### 20. Deux Decks à deux adresses

- Préparation : cas 14 avec le VPN choisi dans les deux Kory.
- Geste : en 4G, **Open** sur la première entrée, revenir, **Open** sur la
  seconde.
- Attendu : chaque entrée ouvre son Deck ; journal chez le seul Deck ouvert.

### 21. Mise à jour de l'APK avec des Decks déjà appairés

- Préparation : un Deck appairé avec l'APK précédente, serveur non redémarré.
- Geste : `adb install -r` de l'APK à valider, **Open**, sans reset de clé.
- Attendu : le Deck s'affiche sans nouveau scan. Puis appairer un second Deck :
  les deux entrées s'ouvrent.

### 22. Les approbations ne changent pas

- Geste : après la mise à jour du cas 21, provoquer une demande d'approbation en
  4G, VPN coupé.
- Attendu : la notification arrive et se traite comme avant.

## Nettoyage

- Au Deck : révoquer les appareils de test, puis arrêter le serveur companion.
- Au téléphone : **Forget** sur les Decks de test et options développeur
  remises en l'état ; réinstaller l'APK à valider si une APK jetable l'a
  remplacée.
- Arrêter le Deck d'essai.
- Supprimer la copie jetable qui a servi à construire l'APK.
