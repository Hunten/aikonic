export type Lang = 'en' | 'ro';
/** Language names are autonyms: the same in every UI language. */
export const LANGS: { id: Lang; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'ro', label: 'Română' },
];
