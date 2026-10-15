// A PUBLIC server module: its actions answer visitors of the site, not only its editors. Built
// exactly like a server module; its private descriptor says `public`.
export default {
  services: [
    { name: 'signup', run: (email: string) => ({ signed: email }) },
  ],
};
