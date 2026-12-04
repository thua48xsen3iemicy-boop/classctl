class classctl_teacher (
  Pattern[/\A[0-9a-f]{40}\z/] $revision,
  String[1] $release_source = 'puppet:///modules/classctl_student/releases',
) {
  classctl_teacher::update { 'classctl':
    revision       => $revision,
    release_source => $release_source,
  }
}
