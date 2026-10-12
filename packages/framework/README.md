# @mosetta/framework

The framework every block runs on, as a block.

A page runs one copy of each framework package: the newest any of its blocks was built with. The
**updater** block draws nothing — its graph is the framework at the updater's own version, so
placing it on a page lifts every block there to that framework. It is released with the framework,
at the framework's version.

The distribution also brings a **live** prefab, `updater`: placed on a page, it always holds the
updater of the latest framework deployed.
