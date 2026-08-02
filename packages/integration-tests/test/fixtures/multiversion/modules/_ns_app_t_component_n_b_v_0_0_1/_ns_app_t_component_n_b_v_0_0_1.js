// fixture module B — built against react@19 (its dep id carries v_19_2_0)
System.register(['_ns_package_t_package_n_react_v_19_2_0'], function (_export) {
  var react;
  return {
    setters: [function (m) { react = m; }],
    execute: function () {
      _export('marker', react.marker);
      _export('react', react);
    },
  };
});
