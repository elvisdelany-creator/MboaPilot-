// à qui l'on écrit : civilité renseignée sur la fiche (jamais devinée) et n° d'abonné donné par CANAL+ s'il est connu
export interface DestinataireRelance {
  civilite?: "M" | "MME" | null;
  prenom: string;
  nom: string;
  numeroAbonneCanal?: string | null;
}

export interface DonneesAbonnementRelance {
  entreprise: string; // nom de la boutique, vide si inconnu
  famille: string; // ex. « CANAL+ »
  formule: string; // ex. « ACCESS »
  client: DestinataireRelance;
  dateFin: string; // déjà au format JJ/MM/AAAA
  contact?: string; // fin du message : où joindre la boutique (voir texteContactMessage), absent ou vide si aucun numéro n'est renseigné
}

export interface DonneesRelanceEcheance extends DonneesAbonnementRelance {
  joursRestants: number;
  rang: 1 | 2 | 3; // jalon atteint : 1 = le plus urgent
}

// le délai réel avant l'échéance, tel qu'on le dit à un client : « aujourd'hui », « demain », « dans 5 jours ». Sert au SMS comme au
// tableau de bord (le palier d'alerte J-7/J-3/J-1 n'est pas le nombre de jours restants : à 5 jours de l'échéance, le palier est 7)
export function delaiEcheance(joursRestants: number): string {
  if (joursRestants <= 0) return "aujourd'hui";
  if (joursRestants === 1) return "demain";
  return `dans ${joursRestants} jours`;
}

// « M. NGA », « Mme NGA », ou « Jean NGA » quand la fiche ne dit pas : on ne devine pas d'après le prénom
export function salutation(client: DestinataireRelance): string {
  if (client.civilite === "M") return `M. ${client.nom.trim()}`;
  if (client.civilite === "MME") return `Mme ${client.nom.trim()}`;
  return [client.prenom, client.nom].map((p) => p.trim()).filter(Boolean).join(" ");
}

// la boutique signe en tête ; la ligne de contact, quand il y en a une, suit la consigne
export function assemblerRelance(entreprise: string, texte: string): string {
  const boutique = entreprise.trim();
  return boutique ? `${boutique} : ${texte}` : texte.charAt(0).toUpperCase() + texte.slice(1);
}

const avecContact = (texte: string, contact: string | undefined) => (contact?.trim() ? `${texte} ${contact.trim()}` : texte);

const mentionAbonne = (client: DestinataireRelance) => (client.numeroAbonneCanal ? ` (abonné n° ${client.numeroAbonneCanal})` : "");

// 4.4 : J-7 courtoisie, J-3 relance ferme, J-1 dernier rappel. Le client doit savoir qui lui écrit, pour quel abonnement et quand ; le ton suit
// le jalon atteint (rattrapage compris), l'échéance est dite en clair avec sa date.
export function messageRelanceEcheance(donnees: DonneesRelanceEcheance): string {
  const { client, dateFin, joursRestants, rang, famille, formule, contact } = donnees;
  const qui = salutation(client);
  const abonne = mentionAbonne(client);
  if (rang === 3) {
    const texte = `Bonjour ${qui}, votre abonnement ${famille} formule ${formule}${abonne} arrive à échéance ${delaiEcheance(joursRestants)}, le ${dateFin}. Réabonnez-vous dès maintenant pour profiter de vos programmes sans coupure.`;
    return `${avecContact(assemblerRelance(donnees.entreprise, texte), contact)} Merci de votre fidélité !`;
  }
  if (rang === 2) {
    const accroche = joursRestants >= 2 ? `plus que ${joursRestants} jours` : `échéance ${delaiEcheance(joursRestants)}`;
    const texte = `${qui}, ${accroche} ! Votre formule ${famille} ${formule}${abonne} expire le ${dateFin}. Réabonnez-vous vite pour éviter la suspension.`;
    return avecContact(assemblerRelance(donnees.entreprise, texte), contact);
  }
  const texte = `${qui}, dernier rappel : votre formule ${famille} ${formule}${abonne} expire ${delaiEcheance(joursRestants)}, ${dateFin}. Réabonnez-vous sans attendre et ne manquez rien.`;
  return avecContact(assemblerRelance(donnees.entreprise, texte), contact);
}
