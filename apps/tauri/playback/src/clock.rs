use super::PlaybackStatus;

/// Keep transport state independent of the lifetime of the video output.
/// A zero revision means that no decoder is currently attached. The owner
/// clears the clock when it releases or replaces the playback session.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackClock {
    pub track_revision: u64,
    pub time: Option<f64>,
    pub duration: Option<f64>,
    pub paused: bool,
    pub ended: bool,
}

impl PlaybackClock {
    pub fn observe(&mut self, status: &PlaybackStatus) {
        self.observe_sample(
            Self {
                track_revision: status.track_revision,
                time: status.position,
                duration: status.duration,
                paused: status.paused,
                ended: status.ended,
            },
            status.buffering,
        );
    }

    fn observe_sample(&mut self, mut sample: Self, buffering: bool) {
        if sample.track_revision == 0 {
            return;
        }
        let same = self.track_revision == sample.track_revision;
        sample.duration = sample
            .duration
            .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
            .or(if same { self.duration } else { None });
        sample.time = sample
            .time
            .filter(|seconds| {
                seconds.is_finite() && *seconds >= 0.0 && (!buffering || sample.ended)
            })
            .or(if sample.ended { sample.duration } else { None })
            .or(if same { self.time } else { None });
        *self = sample;
    }
}

#[cfg(test)]
mod tests {
    use super::PlaybackClock;

    #[test]
    fn unavailable_or_buffering_samples_do_not_erase_a_paused_position() {
        let mut clock = PlaybackClock {
            track_revision: 71,
            time: Some(12.5),
            duration: Some(360.0),
            ..Default::default()
        };
        for (time, buffering) in [
            (None, false),
            (Some(f64::NAN), false),
            (Some(-1.0), false),
            (Some(0.0), true),
            (Some(86.0), true),
        ] {
            clock.observe_sample(
                PlaybackClock {
                    time,
                    duration: Some(0.0),
                    paused: true,
                    ..clock
                },
                buffering,
            );
            assert_eq!(clock.time, Some(12.5));
            assert_eq!(clock.duration, Some(360.0));
            assert!(clock.paused);
        }
        clock.observe_sample(PlaybackClock::default(), false);
        assert_eq!(clock.track_revision, 71);
        assert_eq!(clock.time, Some(12.5));
        clock.observe_sample(
            PlaybackClock {
                time: Some(0.0),
                ..clock
            },
            false,
        );
        assert_eq!(clock.time, Some(0.0));
    }

    #[test]
    fn eof_can_use_the_confirmed_length_but_a_new_revision_cannot() {
        let mut clock = PlaybackClock {
            track_revision: 5,
            time: Some(39.8),
            duration: Some(40.0),
            ..Default::default()
        };
        clock.observe_sample(
            PlaybackClock {
                track_revision: 5,
                ended: true,
                ..Default::default()
            },
            true,
        );
        assert_eq!(clock.time, Some(40.0));
        assert!(clock.ended);
        clock.observe_sample(
            PlaybackClock {
                track_revision: 6,
                duration: Some(f64::INFINITY),
                ..Default::default()
            },
            false,
        );
        assert_eq!(clock.time, None);
        assert_eq!(clock.duration, None);
        assert!(!clock.ended);
        clock.observe_sample(
            PlaybackClock {
                time: Some(4.0),
                ..clock
            },
            false,
        );
        assert_eq!(clock.time, Some(4.0));
        assert_eq!(clock.duration, None);
    }
}
