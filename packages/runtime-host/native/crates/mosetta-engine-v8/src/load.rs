use mosetta_host_api::EngineStats;
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Instant;

/// Integrate queue depth and idle lanes at transitions. Sampling on a timer would
/// miss short queues and wake otherwise idle workers.
pub(crate) struct PoolLoad {
    last: Instant,
    active: Vec<usize>,
    queued: usize,
    idle: usize,
    peak: usize,
    idle_queued_ns: u128,
    wait_ns: u128,
}

impl PoolLoad {
    pub fn new(lanes: usize) -> Self {
        Self {
            last: Instant::now(),
            active: vec![0; lanes],
            queued: 0,
            idle: lanes,
            peak: 0,
            idle_queued_ns: 0,
            wait_ns: 0,
        }
    }

    fn tick(&mut self) {
        let now = Instant::now();
        if self.queued != 0 {
            let ns = now.duration_since(self.last).as_nanos();
            self.wait_ns += ns * self.queued as u128;
            self.idle_queued_ns += ns * self.idle as u128;
        }
        self.last = now;
    }

    pub fn snapshot(&mut self, stats: &mut EngineStats) {
        self.tick();
        stats.idle_lanes = self.idle;
        stats.queued_invocations = self.queued;
        stats.peak_queued_invocations = self.peak;
        stats.idle_while_queued_us = (self.idle_queued_ns / 1000) as u64;
        stats.queue_wait_us = (self.wait_ns / 1000) as u64;
    }
}

/// A submission remains queued through channel backpressure and priority admission,
/// then active until the stream and waitUntil tasks finish. Dropping rolls back either state.
pub(crate) struct LaneTicket {
    pool: Arc<Mutex<PoolLoad>>,
    lane: usize,
    active: bool,
}

impl LaneTicket {
    pub fn enqueue(pool: &Arc<Mutex<PoolLoad>>, lane: usize) -> Self {
        let mut load = pool.lock();
        load.tick();
        load.queued += 1;
        load.peak = load.peak.max(load.queued);
        Self {
            pool: pool.clone(),
            lane,
            active: false,
        }
    }

    pub fn admit(&mut self) {
        let mut load = self.pool.lock();
        load.tick();
        load.queued -= 1;
        if load.active[self.lane] == 0 {
            load.idle -= 1;
        }
        load.active[self.lane] += 1;
        self.active = true;
    }
}

impl Drop for LaneTicket {
    fn drop(&mut self) {
        let mut load = self.pool.lock();
        load.tick();
        if self.active {
            load.active[self.lane] -= 1;
            if load.active[self.lane] == 0 {
                load.idle += 1;
            }
        } else {
            load.queued -= 1;
        }
    }
}
