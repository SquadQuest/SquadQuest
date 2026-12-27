import 'package:flutter/material.dart';
import 'package:geobase/coordinates.dart';
import 'package:maplibre_gl/maplibre_gl.dart';
import 'package:open_location_code/open_location_code.dart' as pluscode;

import 'package:squadquest/models/user.dart';
import 'package:squadquest/models/topic.dart';

typedef InstanceID = String;
typedef InstanceMemberID = String;

enum InstanceVisibility { private, friends, public }

/// Who can see an event, as the app presents it: one choice per level.
///
/// Stored as a pair of columns, `visibility` and `friends_of_friends`, rather
/// than as a value of their own in `visibility`, because app versions that
/// predate [friendsOfFriends] fail on a visibility they don't know. See
/// docs/friends-of-friends-visibility.md.
enum InstanceAudience {
  private(InstanceVisibility.private),
  friends(InstanceVisibility.friends),
  friendsOfFriends(InstanceVisibility.friends),
  public(InstanceVisibility.public);

  const InstanceAudience(this.visibility);

  final InstanceVisibility visibility;
}

enum InstanceStatus { draft, live, canceled }

enum InstanceMemberStatus { invited, no, maybe, yes, omw }

enum InstanceTimeGroup { current, upcoming, past }

Map<InstanceAudience, Icon> audienceIcons = {
  InstanceAudience.private: const Icon(Icons.lock),
  InstanceAudience.friends: const Icon(Icons.people),
  InstanceAudience.friendsOfFriends: const Icon(Icons.diversity_3),
  InstanceAudience.public: const Icon(Icons.public),
};

Map<InstanceStatus, Icon> statusIcons = {
  InstanceStatus.canceled: const Icon(Icons.cancel_outlined),
};

Map<InstanceMemberStatus, Icon> rsvpIcons = {
  InstanceMemberStatus.invited: const Icon(Icons.mail),
  InstanceMemberStatus.no: const Icon(Icons.cancel),
  InstanceMemberStatus.maybe: const Icon(Icons.question_mark),
  InstanceMemberStatus.yes: const Icon(Icons.check_circle),
  InstanceMemberStatus.omw: const Icon(Icons.run_circle_outlined),
};

class Instance {
  Instance(
      {this.id,
      this.createdAt,
      this.createdBy,
      this.createdById,
      this.updatedAt,
      this.status = InstanceStatus.live,
      required this.startTimeMin,
      required this.startTimeMax,
      this.endTime,
      this.topic,
      this.topicId,
      required this.title,
      required this.visibility,
      this.friendsOfFriends = false,
      required this.locationDescription,
      this.rallyPoint,
      this.trail,
      this.link,
      this.notes,
      this.bannerPhoto})
      : assert(
            (id != null &&
                    createdAt != null &&
                    (createdBy != null || createdById != null)) ||
                (id == null && createdAt == null && createdBy == null),
            'id, createdAt, and createdBy must be all null or all non-null'),
        assert(
            createdById == null ||
                createdBy == null ||
                createdBy.id == createdById,
            'createdBy.id and createdById must match if both are set'),
        assert(topic == null || topicId == null || topic.id == topicId,
            'topic.id and topicId must match if both are set'),
        assert(!friendsOfFriends || visibility == InstanceVisibility.friends,
            'friendsOfFriends only applies to friends visibility');

  final InstanceID? id;
  final DateTime? createdAt;
  final UserProfile? createdBy;
  final UserID? createdById;
  final DateTime? updatedAt;
  final InstanceStatus status;
  final DateTime startTimeMin;
  final DateTime startTimeMax;
  final DateTime? endTime;
  final Topic? topic;
  final TopicID? topicId;
  final String title;
  final InstanceVisibility visibility;

  /// Whether a [InstanceVisibility.friends] event is also open to friends of
  /// the host's friends. Prefer reading [audience].
  final bool friendsOfFriends;
  final String locationDescription;
  final Geographic? rallyPoint;
  final List<Geographic>? trail;
  final Uri? link;
  final String? notes;
  final Uri? bannerPhoto;

  InstanceAudience get audience => switch (visibility) {
        InstanceVisibility.private => InstanceAudience.private,
        InstanceVisibility.friends => friendsOfFriends
            ? InstanceAudience.friendsOfFriends
            : InstanceAudience.friends,
        InstanceVisibility.public => InstanceAudience.public,
      };

  List<LatLng>? get trailLatLngs =>
      trail?.map((p) => LatLng(p.lat, p.lon)).toList();

  LatLng? get rallyPointLatLng =>
      rallyPoint == null ? null : LatLng(rallyPoint!.lat, rallyPoint!.lon);

  String? get rallyPointPlusCode => rallyPoint == null
      ? null
      : pluscode.PlusCode.encode(
              pluscode.LatLng(rallyPoint!.lat, rallyPoint!.lon))
          .toString();

  factory Instance.fromMap(Map<String, dynamic> map) {
    final createdByModel = map['created_by'] is UserProfile
        ? map['created_by']
        : map['created_by'] is Map
            ? UserProfile.fromMap(map['created_by'])
            : null;

    final topicModel = map['topic'] is Topic
        ? map['topic']
        : map['topic'] is Map
            ? Topic.fromMap(map['topic'])
            : null;

    final [longitude, latitude] = map['rally_point_text'] == null
        ? [null, null]
        : map['rally_point_text']
            .substring(6, map['rally_point_text'].length - 1)
            .split(' ');

    // A visibility this version doesn't know reads as private, so that one
    // such event can't break the whole list
    final visibility = map['visibility'] == null
        ? InstanceVisibility.friends
        : InstanceVisibility.values.firstWhere(
            (e) => e.name == map['visibility'],
            orElse: () => InstanceVisibility.private,
          );

    return Instance(
      id: map['id'] as InstanceID?,
      createdAt: map['created_at'] == null
          ? null
          : DateTime.parse(map['created_at']).toLocal(),
      createdBy: createdByModel,
      createdById: createdByModel == null
          ? map['created_by'] as UserID?
          : createdByModel.id,
      updatedAt: map['updated_at'] == null
          ? null
          : DateTime.parse(map['updated_at']).toLocal(),
      status: map['status'] == null
          ? InstanceStatus.live
          : InstanceStatus.values.firstWhere(
              (e) => e.name == map['status'],
            ),
      startTimeMin: DateTime.parse(map['start_time_min']).toLocal(),
      startTimeMax: DateTime.parse(map['start_time_max']).toLocal(),
      endTime: map['end_time'] == null
          ? null
          : DateTime.parse(map['end_time']).toLocal(),
      topic: topicModel,
      topicId: topicModel == null ? map['topic'] as TopicID? : topicModel.id,
      title: map['title'] as String? ?? '',
      visibility: visibility,
      friendsOfFriends: visibility == InstanceVisibility.friends &&
          map['friends_of_friends'] == true,
      locationDescription: map['location_description'] as String? ?? '',
      rallyPoint: map['rally_point_text'] == null
          ? null
          : Geographic(
              lon: double.parse(longitude), lat: double.parse(latitude)),
      trail: map['trail_text'] == null
          ? null
          : () {
              final text = map['trail_text'] as String;
              // Parse LINESTRING(lon1 lat1, lon2 lat2, ...)
              final coordsText = text.substring(11, text.length - 1);
              return coordsText.split(',').map((coord) {
                final parts = coord.trim().split(' ');
                return Geographic(
                  lon: double.parse(parts[0]),
                  lat: double.parse(parts[1]),
                );
              }).toList();
            }(),
      link: map['link'] == null ? null : Uri.parse(map['link']),
      notes: map['notes'],
      bannerPhoto:
          map['banner_photo'] == null ? null : Uri.parse(map['banner_photo']),
    );
  }

  Map<String, dynamic> toMap() {
    final data = {
      'status': status.name,
      'start_time_min': startTimeMin.toUtc().toIso8601String(),
      'start_time_max': startTimeMax.toUtc().toIso8601String(),
      'end_time': endTime?.toUtc().toIso8601String(),
      'topic': topic?.id ?? topicId,
      'title': title,
      'visibility': visibility.name,
      'friends_of_friends': friendsOfFriends,
      'location_description': locationDescription,
      'rally_point': rallyPoint == null
          ? null
          : 'POINT(${rallyPoint!.lon} ${rallyPoint!.lat})',
      'trail': trail == null
          ? null
          : 'LINESTRING(${trail!.map((p) => '${p.lon} ${p.lat}').join(',')})',
      'link': link?.toString(),
      'notes': notes,
      'banner_photo': bannerPhoto?.toString(),
    };

    if (id != null) {
      data['id'] = id!;
    }

    if (updatedAt != null) {
      data['updated_at'] = updatedAt!.toUtc().toIso8601String();
    }

    return data;
  }

  @override
  String toString() {
    return 'Instance{id: $id, title: $title}';
  }

  InstanceTimeGroup getTimeGroup([DateTime? now]) {
    now ??= DateTime.now();

    if (startTimeMin.isAfter(now)) {
      return InstanceTimeGroup.upcoming;
    }

    if (status == InstanceStatus.canceled ||
        (endTime != null && endTime!.isBefore(now)) ||
        startTimeMax.isBefore(now.subtract(const Duration(hours: 12)))) {
      return InstanceTimeGroup.past;
    }

    return InstanceTimeGroup.current;
  }
}

class InstanceMember {
  InstanceMember({
    this.id,
    this.createdAt,
    this.createdBy,
    this.createdById,
    this.instance,
    this.instanceId,
    this.member,
    this.memberId,
    required this.status,
    this.chatLastSeen,
    this.note,
  })  : assert(
            (id != null &&
                    createdAt != null &&
                    (createdBy != null || createdById != null)) ||
                (id == null && createdAt == null && createdBy == null),
            'id, createdAt, and createdBy must be all null or all non-null'),
        assert(
            createdById == null ||
                createdBy == null ||
                createdBy.id == createdById,
            'createdBy.id and createdById must match if both are set'),
        assert(
            instance == null || instanceId == null || instance.id == instanceId,
            'instance.id and instanceId must match if both are set'),
        assert(member == null || memberId == null || member.id == memberId,
            'member.id and memberId must match if both are set');

  final InstanceID? id;
  final DateTime? createdAt;
  final UserProfile? createdBy;
  final UserID? createdById;
  final Instance? instance;
  final InstanceID? instanceId;
  final UserProfile? member;
  final UserID? memberId;
  final InstanceMemberStatus status;
  final DateTime? chatLastSeen;
  final String? note;

  factory InstanceMember.fromMap(Map<String, dynamic> map) {
    final createdByModel = map['created_by'] is UserProfile
        ? map['created_by']
        : map['created_by'] is Map
            ? UserProfile.fromMap(map['created_by'])
            : null;
    final instanceModel = map['instance'] is Instance
        ? map['instance']
        : map['instance'] is Map
            ? Instance.fromMap(map['instance'])
            : null;
    final memberModel = map['member'] is UserProfile
        ? map['member']
        : map['member'] is Map
            ? UserProfile.fromMap(map['member'])
            : null;

    return InstanceMember(
      id: map['id'] as InstanceMemberID,
      createdAt: DateTime.parse(map['created_at']).toLocal(),
      createdBy: createdByModel,
      createdById: createdByModel == null
          ? map['created_by'] as UserID
          : createdByModel.id,
      instance: instanceModel,
      instanceId: instanceModel == null
          ? map['instance'] as InstanceID
          : instanceModel.id,
      member: memberModel,
      memberId: memberModel == null ? map['member'] as UserID : memberModel.id,
      status: InstanceMemberStatus.values.firstWhere(
        (e) => e.name == map['status'],
      ),
      chatLastSeen: map['chat_last_seen'] == null
          ? null
          : DateTime.parse(map['chat_last_seen']).toLocal(),
      note: map['note'] as String?,
    );
  }

  Map<String, dynamic> toMap() {
    final data = {
      'instance': instance?.id ?? instanceId,
      'member': member?.id ?? memberId,
      'status': status.name,
      'chat_last_seen': chatLastSeen?.toUtc().toIso8601String(),
      'note': note,
    };

    if (id != null) {
      data['id'] = id!;
    }

    return data;
  }

  @override
  String toString() {
    return 'InstanceMember{instance: $instanceId, member: $memberId, status: $status}';
  }
}
