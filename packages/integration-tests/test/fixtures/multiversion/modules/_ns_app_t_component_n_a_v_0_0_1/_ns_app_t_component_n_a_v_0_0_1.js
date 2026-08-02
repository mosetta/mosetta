// fixture module A — built against react@18 (its dep id carries v_18_0_0)
System.register(['_ns_package_t_package_n_react_v_18_0_0'], function (_export) {
  var react;
  return {
    setters: [function (m) { react = m; }],
    execute: function () {
      _export('marker', react.marker); // which react this module actually linked against
      _export('react', react); // the react instance (for identity comparison)
    },
  };
});
