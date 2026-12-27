import 'package:flutter_test/flutter_test.dart';

import 'package:squadquest/models/instance.dart';

/// An event row as PostgREST returns it, before the columns under test.
Map<String, dynamic> _row(Map<String, dynamic> columns) => {
      'id': 'test-event',
      'created_at': '2050-11-01T12:00:00Z',
      'created_by': 'test-user',
      'start_time_min': '2050-12-31T22:00:00Z',
      'start_time_max': '2050-12-31T22:15:00Z',
      ...columns,
    };

void main() {
  group('Instance.fromMap', () {
    test('reads a missing friends_of_friends column as false', () {
      final event = Instance.fromMap(_row({'visibility': 'friends'}));

      expect(event.friendsOfFriends, isFalse);
      expect(event.audience, InstanceAudience.friends);
    });

    test('reads a flagged friends event', () {
      final event = Instance.fromMap(
          _row({'visibility': 'friends', 'friends_of_friends': true}));

      expect(event.visibility, InstanceVisibility.friends);
      expect(event.friendsOfFriends, isTrue);
      expect(event.audience, InstanceAudience.friendsOfFriends);
    });

    test('ignores the flag on any other visibility', () {
      for (final visibility in ['private', 'public', 'something-new']) {
        final event = Instance.fromMap(
            _row({'visibility': visibility, 'friends_of_friends': true}));

        expect(event.friendsOfFriends, isFalse, reason: visibility);
      }
    });

    test('reads an unknown visibility as private instead of throwing', () {
      final event = Instance.fromMap(_row({'visibility': 'something-new'}));

      expect(event.visibility, InstanceVisibility.private);
      expect(event.audience, InstanceAudience.private);
    });

    test('keeps defaulting to friends when there is no visibility', () {
      expect(Instance.fromMap(_row({})).visibility, InstanceVisibility.friends);
    });
  });

  test('toMap writes both columns for every audience', () {
    final written = {
      for (final audience in InstanceAudience.values)
        audience: Instance(
          title: 'Test',
          startTimeMin: DateTime(2050),
          startTimeMax: DateTime(2050),
          locationDescription: 'Somewhere',
          visibility: audience.visibility,
          friendsOfFriends: audience == InstanceAudience.friendsOfFriends,
        ).toMap(),
    }.map((audience, map) =>
        MapEntry(audience, (map['visibility'], map['friends_of_friends'])));

    expect(written, {
      InstanceAudience.private: ('private', false),
      InstanceAudience.friends: ('friends', false),
      // the stored visibility stays one that older app versions can read
      InstanceAudience.friendsOfFriends: ('friends', true),
      InstanceAudience.public: ('public', false),
    });
  });
}
